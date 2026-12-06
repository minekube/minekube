/**
 * `mk deploy`, `mk versions`, `mk deployments`, `mk rollback` and `mk undeploy` as a developer runs them: the real CLI,
 * in a project of its own, against a local registry in workerd that the test starts on a port of its own.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Stream, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { localRegistry } from "./registry.ts";

const cli = `${import.meta.dir}/cli.ts`;

const config = `import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        lobby: { platform: "velocity", entry: "network.ts" },
        bot: { platform: "client", entry: "bot.ts" },
      },
      targets: {
        prod: { network: "deploy-test", selector: "*" },
        canary: { network: "deploy-test", selector: "channel=canary" },
        launch: { network: "deploy-test", selector: "*", hostnames: ["arena"] },
      },
    }),
  ],
});
`;

/** A port nothing listens on now, for the test's own registry. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

/** `mk` as a developer runs it in `project`: its output, both streams, and its exit code. */
const mkIn = (project: string, env: Record<string, string>) => (...args: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], { cwd: project, env, extendEnv: true, stdin: "ignore" }));
    const output = yield* Stream.mkString(Stream.decodeText(handle.all));
    const code: number = yield* handle.exitCode;
    return { code, output };
  }));

type Mk = ReturnType<typeof mkIn>;

const run = <E>(effect: (mk: Mk, project: string) => Effect.Effect<void, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    // In the CLI's package, so the project resolves @minekube/vite and Vite as one from `mk init` does.
    const project = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".deploy-test-" });
    yield* fs.writeFileString(path.join(project, "vite.config.ts"), config);
    yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"one\" };\n");
    yield* fs.writeFileString(path.join(project, "bot.ts"), "export default { bot: true };\n");
    const port = yield* freePort;
    const registry = yield* localRegistry(path.join(home, "registry.log"), port).pipe(
      Effect.provide([
        FetchHttpClient.layer,
        Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })),
      ]),
    );
    yield* effect(mkIn(project, { MINEKUBE_HOME: home, MINEKUBE_REGISTRY: registry }), project);
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

/** The first group `pattern` matches in `output`, or "". */
const group = (output: string, pattern: RegExp) =>
  Option.getOrElse(Option.flatMap(String.match(output, pattern), (match) => Option.fromUndefinedOr(match[1])), () => "");

/** The version id `mk` printed after `word`. */
const versionIn = (output: string, word: string) => group(output, new RegExp(`${word} version ([0-9a-f]{12})`));

describe("mk deploy and versions", () => {
  test("uploads what the build left in dist/, deploys versions to targets, rolls back and undeploys", () =>
    run((mk, project) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // Several targets: mk names them rather than guess.
        const ambiguous = yield* mk("deploy");
        expect(ambiguous.code).not.toBe(0);
        expect(ambiguous.output).toContain("vite.config.ts has the targets prod, canary, launch: name one");

        // Hostnames are planned: refused, not ignored.
        const planned = yield* mk("deploy", "launch");
        expect(planned.code).not.toBe(0);
        expect(planned.output).toContain("targets.launch.hostnames in vite.config.ts is not yet supported");

        // The first deploy: the proxy bundle goes up, the client bundle stays here.
        const first = yield* mk("deploy", "prod", "--message", "First", "--tag", "v1");
        expect(first.code).toBe(0);
        expect(first.output).toContain("Not uploaded: bot (client");
        const one = versionIn(first.output, "Deployed");
        expect(one).toHaveLength(12);
        const manifest = yield* fs.readFileString(path.join(project, "dist", "minekube.json"));
        expect(manifest).toContain("\"lobby\"");

        // A second version, uploaded without a deployment: nothing runs it yet.
        yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"two\" };\n");
        const uploaded = yield* mk("versions", "upload");
        expect(uploaded.code).toBe(0);
        const two = versionIn(uploaded.output, "Uploaded");
        expect(two).not.toBe(one);
        const versions = yield* mk("versions", "list");
        expect(versions.output).toMatch(new RegExp(`${two}.*lobby \\(velocity\\)`));
        expect(versions.output).toMatch(new RegExp(`${one}.*"First"\\s+v1\\s+<- \\*`));
        // Without --message and --tag, the version is described by the project's git commit.
        expect(group(versions.output, new RegExp(`${two}.*  (\\S+)$`, "m"))).not.toBe("");

        // The upload is deployed to prod, then rolled back, then forward again.
        const deployedTwo = yield* mk("versions", "deploy", two, "--target", "prod");
        expect(deployedTwo.code).toBe(0);
        const deployments = yield* mk("deployments", "list");
        expect(deployments.output).toMatch(new RegExp(`\\*\\s+${two}.*before ${one}\\s+\\(target prod, launch\\)`));
        const back = yield* mk("rollback", "--target", "prod");
        expect(back.output).toContain(`Rolled prod (every server in deploy-test) back to version ${one}`);
        const forward = yield* mk("rollback", "--target", "prod");
        expect(forward.output).toContain(`back to version ${two}`);

        // Canary: a version by id, nothing before it to roll back to, then undeployed.
        const canary = yield* mk("versions", "deploy", one, "--target", "canary");
        expect(canary.code).toBe(0);
        const nothingBefore = yield* mk("rollback", "--target", "canary");
        expect(nothingBefore.code).not.toBe(0);
        expect(nothingBefore.output).toContain(`That selector ran no revision before ${one}; name one`);
        const undeployed = yield* mk("undeploy", "canary");
        expect(undeployed.code).toBe(0);
        const listed = yield* mk("deployments", "list");
        expect(listed.output).not.toContain("channel=canary");
        expect(listed.output).toContain("(target prod, launch)");

        // A version the network does not have.
        const unknown = yield* mk("versions", "deploy", "0123456789ab", "--target", "prod");
        expect(unknown.code).not.toBe(0);
        expect(unknown.output).toContain("deploy-test has no recent revision 0123456789ab");
      })), 180_000);

  test("tags a version with its commit, not with the release tag before it", () =>
    run((mk, project) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const git = (...args: ReadonlyArray<string>) =>
          spawner.string(ChildProcess.make("git", ["-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { stdin: "ignore" }));
        // A release tag, a commit after it and an uncommitted change: git describe alone says v1.0.0-1-g<hash>-dirty.
        yield* git("init", "--quiet");
        yield* git("add", ".");
        yield* git("commit", "--quiet", "-m", "Release");
        yield* git("tag", "--annotate", "v1.0.0", "-m", "v1.0.0");
        yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"after\" };\n");
        yield* git("commit", "--quiet", "--all", "-m", "After the release");
        yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"dirty\" };\n");
        const commit = String.slice(String.trim(yield* git("rev-parse", "HEAD")), 0, 12);

        const deployed = yield* mk("deploy", "prod");
        expect(deployed.output).toContain("Deployed version");
        expect(deployed.code).toBe(0);
        const versions = yield* mk("versions", "list");
        expect(versions.output).toMatch(new RegExp(`"After the release"\\s+${commit}-dirty\\s+<- \\*`));
      })), 180_000);
});
