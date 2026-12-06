/**
 * `mk deploy`, `mk versions`, `mk deployments`, `mk rollback` and `mk undeploy` as a developer runs them: the real CLI,
 * in a project of its own, against a local registry in workerd that the test starts on a port of its own.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { FromConnector, proof, proofHeaders } from "@minekube/network/Registry";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Random, Schedule, Schema, Stream, String } from "effect";
import { Hex } from "effect/encoding";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { api, localRegistry } from "./registry.ts";

const cli = `${import.meta.dir}/cli.ts`;

/** The project's configuration, deploying to `network`. */
const config = (network: string) => `import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        lobby: { platform: "velocity", entry: "network.ts" },
        bot: { platform: "client", entry: "bot.ts" },
      },
      velocity: { version: "4.3.1" },
      targets: {
        prod: { network: "${network}", selector: "*" },
        canary: { network: "${network}", selector: "channel=canary" },
        launch: { network: "${network}", selector: "*", hostnames: ["arena"] },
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

/**
 * What a test gets: `mk` in a project that deploys to `network`, a network of its own, as the local registry keeps its
 * state between runs; and the registry's API as its admin, for what would take `mk` too long (many uploads, requests at
 * once).
 */
interface Context {
  readonly mk: Mk;
  readonly registryUrl: string;
  readonly project: string;
  readonly network: string;
  readonly registry: Effect.Success<ReturnType<typeof api>>;
}

const run = <E>(effect: (context: Context) => Effect.Effect<void, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    // In the CLI's package, so the project resolves @minekube/vite and Vite as one from `mk init` does.
    const project = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".deploy-test-" });
    const network = `deploy-test-${(yield* Random.nextIntBetween(0, 2 ** 40)).toString(36)}`;
    yield* fs.writeFileString(path.join(project, "vite.config.ts"), config(network));
    yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"one\" };\n");
    yield* fs.writeFileString(path.join(project, "bot.ts"), "export default { bot: true };\n");
    const port = yield* freePort;
    const { registry, client } = yield* Effect.gen(function* () {
      const registry = yield* localRegistry(path.join(home, "registry.log"), port);
      return { registry, client: yield* api(registry) };
    }).pipe(
      Effect.provide([
        FetchHttpClient.layer,
        Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })),
      ]),
    );
    yield* effect({ mk: mkIn(project, { MINEKUBE_HOME: home, MINEKUBE_REGISTRY: registry }), registryUrl: registry, project, network, registry: client });
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

class InstanceFailed extends Schema.TaggedError<InstanceFailed, { readonly brand: unique symbol }>()("InstanceFailed", { reason: Schema.String }) {}

/**
 * An instance of `network` on Velocity at `version`, as its connector makes it: a key the registry admits, and a
 * control channel that said hello. Connected until the scope closes; returns its id once the registry lists it.
 */
const instanceOn = (registryUrl: string, registry: Context["registry"], network: string, version: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = Hex.encode(new Uint8Array(raw));
    yield* registry.admin.admit({ payload: { id, network } });
    const at = yield* Clock.currentTimeMillis;
    const signed = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
    const headers = { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: Hex.encode(new Uint8Array(signed)) };
    const socket = yield* Effect.acquireRelease(
      Effect.callback<WebSocket, InstanceFailed>((resume) => {
        // Bun's WebSocket takes headers, which the DOM's constructor type does not know; checked as a WebSocket below.
        const made: unknown = Reflect.construct(WebSocket, [`${String.replace(registryUrl, /^http/, "ws")}/v1/connect`, { headers }]);
        if (!(made instanceof WebSocket)) return resume(Effect.fail(InstanceFailed.make({ reason: "No WebSocket" })));
        made.addEventListener("open", () => resume(Effect.succeed(made)));
        made.addEventListener("error", () => resume(Effect.fail(InstanceFailed.make({ reason: "The control channel did not open" }))));
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    const hello = yield* Schema.encodeEffect(Schema.fromJsonString(FromConnector))({
      _tag: "Hello", labels: {}, platform: "velocity", version, load: { ready: true, players: 0, maxPlayers: 0 }, addrs: [],
    });
    socket.send(hello);
    yield* registry.admin.instances({ query: { network } }).pipe(
      Effect.filterOrFail((instances) => Array.some(instances, (instance) => instance.id === id && instance.online), () => InstanceFailed.make({ reason: "Not listed yet" })),
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
    );
    return id;
  });

/** The first group `pattern` matches in `output`, or "". */
const group = (output: string, pattern: RegExp) =>
  Option.getOrElse(Option.flatMap(String.match(output, pattern), (match) => Option.fromUndefinedOr(match[1])), () => "");

/** The version id `mk` printed after `word`. */
const versionIn = (output: string, word: string) => group(output, new RegExp(`${word} version ([0-9a-f]{12})`));

describe("mk deploy and versions", () => {
  test("uploads what the build left in dist/, deploys versions to targets, rolls back and undeploys", () =>
    run(({ mk, project, network }) =>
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
        expect(versions.output).toMatch(new RegExp(`${two}.*lobby \\(velocity 4\\.3\\.1\\)`));
        expect(versions.output).toMatch(new RegExp(`${one}.*"First"\\s+v1\\s+<- \\*`));
        // Without --message and --tag, the version is described by the project's git commit.
        expect(group(versions.output, new RegExp(`${two}.*  (\\S+)$`, "m"))).not.toBe("");

        // The upload is deployed to prod, then rolled back, then forward again.
        const deployedTwo = yield* mk("versions", "deploy", two, "--target", "prod");
        expect(deployedTwo.code).toBe(0);
        const deployments = yield* mk("deployments", "list");
        expect(deployments.output).toMatch(new RegExp(`\\*\\s+${two}.*before ${one}\\s+\\(target prod, launch\\)`));
        const back = yield* mk("rollback", "--target", "prod");
        expect(back.output).toContain(`Rolled prod (every server in ${network}) back to version ${one}`);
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
        expect(undeployed.output).toContain(`The version stays: mk versions deploy ${one} --target canary`);
        // The deployment's history went with it: a rollback needs the version named.
        const afterUndeploy = yield* mk("rollback", "--target", "canary");
        expect(afterUndeploy.output).toContain("assigns nothing to that selector, so there is nothing to roll back");
        const redeployed = yield* mk("versions", "deploy", two, "--target", "canary");
        expect(redeployed.code).toBe(0);
        const noHistory = yield* mk("rollback", "--target", "canary");
        expect(noHistory.output).toContain(`That selector ran no revision before ${two}; name one`);
        const named = yield* mk("rollback", one, "--target", "canary");
        expect(named.output).toContain(`back to version ${one}`);
        yield* mk("undeploy", "canary");
        const listed = yield* mk("deployments", "list");
        expect(listed.output).not.toContain("channel=canary");
        expect(listed.output).toContain("(target prod, launch)");

        // A version the network does not have.
        const unknown = yield* mk("versions", "deploy", "0123456789ab", "--target", "prod");
        expect(unknown.code).not.toBe(0);
        expect(unknown.output).toContain(`${network} has no revision 0123456789ab`);
      })), 180_000);

  test("finds a version by its short id however many versions came after it", () =>
    run(({ mk, network, registry }) =>
      Effect.gen(function* () {
        const first = yield* mk("deploy", "prod");
        const old = versionIn(first.output, "Deployed");
        // More versions than mk versions list shows.
        yield* Effect.forEach(Array.range(1, 60), (n) =>
          registry.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
          { concurrency: 8, discard: true });
        const versions = yield* mk("versions", "list");
        expect(versions.output).not.toMatch(new RegExp(`^  ${old}`, "m"));

        const again = yield* mk("versions", "deploy", old, "--target", "canary");
        expect(again.output).toContain(`Deployed version ${old}`);
        expect(again.code).toBe(0);
        // The whole id, for a version whose first 12 characters another one shares.
        const full = yield* mk("versions", "list", "--full");
        expect(full.output).toMatch(/^  [0-9a-f]{64}  /m);
      })), 180_000);

  test("rolls back in one step, so a deployment at the same time is never lost", () =>
    run(({ network, registry }) =>
      Effect.gen(function* () {
        const upload = (n: number) =>
          Effect.map(
            registry.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
            ({ id }) => id,
          );
        const [w, x, y] = yield* Effect.forEach([1, 2, 3], upload, { concurrency: 1 });
        const deploy = (selector: string, revision: string) => registry.admin.publish({ payload: { network, selector, revision } });
        // Each round: w, then x on its own selector, then a rollback and a deployment of y at once. In some order,
        // that is y after w (rolled back first) or x after y (deployed first); never w after y, as it was when the
        // rollback read x's assignment, the deployment came in, and the rollback assigned w over y.
        const selectors = Array.map(Array.range(1, 40), (round) => `round=${round}`);
        yield* Effect.forEach(selectors, (selector) =>
          Effect.gen(function* () {
            yield* deploy(selector, w);
            yield* deploy(selector, x);
            yield* Effect.all([registry.admin.rollback({ payload: { network, selector } }), deploy(selector, y)], { concurrency: 2 });
          }), { concurrency: 8, discard: true });
        const { assignments } = yield* registry.admin.revisions({ query: { network } });
        const outcomes = Array.map(selectors, (selector) => {
          const found = Array.findFirst(assignments, (assignment) => assignment.selector === selector);
          return Option.match(found, { onNone: () => "none", onSome: ({ revision, previous }) => `${revision === w ? "w" : revision === x ? "x" : "y"} after ${previous === w ? "w" : previous === x ? "x" : "y"}` });
        });
        expect(Array.filter(outcomes, (outcome) => outcome !== "y after w" && outcome !== "x after y")).toEqual([]);
      })), 180_000);

  test("warns about servers of another platform version, and refuses with --strict-versions", () =>
    run(({ mk, network, registry, registryUrl }) =>
      Effect.gen(function* () {
        // Velocity says its commit and build after the version; the project builds for 4.3.1.
        const id = yield* instanceOn(registryUrl, registry, network, "3.4.0-SNAPSHOT (git-8f8b3b2e-b500)");
        const strict = yield* mk("deploy", "prod", "--strict-versions");
        expect(strict.code).not.toBe(0);
        expect(strict.output).toContain(`A server of prod (every server in ${network}) runs another platform version than the bundles were built for:`);
        expect(strict.output).toContain(`${String.slice(id, 0, 12)}  online   velocity 3.4.0-SNAPSHOT: lobby is built for 4.3.1`);
        expect(strict.output).toContain("Not deployed (strict versions)");

        const warned = yield* mk("deploy", "prod");
        expect(warned.code).toBe(0);
        expect(warned.output).toContain("Warning: A server of prod");
        expect(warned.output).toContain("--strict-versions refuses instead");
        const deployed = versionIn(warned.output, "Deployed");
        // The version keeps the platform version, and mk versions deploy checks it as well.
        const versions = yield* mk("versions", "list");
        expect(versions.output).toMatch(new RegExp(`${deployed}.*lobby \\(velocity 4\\.3\\.1\\)`));
        const again = yield* mk("versions", "deploy", deployed, "--target", "canary", "--strict-versions");
        expect(again.code).toBe(0);
        const everyServer = yield* mk("versions", "deploy", deployed, "--target", "prod", "--strict-versions");
        expect(everyServer.code).not.toBe(0);
        expect(everyServer.output).toContain("lobby is built for 4.3.1");

        // More versions than the network lists, built without a version, the newest on every server: the check finds
        // the old one by its id all the same.
        const newer = yield* Effect.forEach(Array.range(1, 55), (n) =>
          Effect.map(registry.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }), ({ id }) => id),
          { concurrency: 8 });
        yield* registry.admin.publish({ payload: { network, selector: "", revision: newer[0]! } });
        const old = yield* mk("versions", "deploy", deployed, "--target", "prod", "--strict-versions");
        expect(old.code).not.toBe(0);
        expect(old.output).toContain("Not deployed (strict versions)");

        // A rollback goes to a version too: to the one named, or the one the target ran before.
        const named = yield* mk("rollback", deployed, "--target", "prod", "--strict-versions");
        expect(named.code).not.toBe(0);
        expect(named.output).toContain("lobby is built for 4.3.1");
        const before = yield* mk("rollback", "--target", "prod", "--strict-versions");
        expect(before.code).not.toBe(0);
        expect(before.output).toContain("Not rolled back (strict versions)");
        const rolled = yield* mk("rollback", "--target", "prod");
        expect(rolled.code).toBe(0);
        expect(rolled.output).toContain("Warning: A server of prod");
        expect(rolled.output).toContain(`Rolled prod (every server in ${network}) back to version ${deployed}`);
      }).pipe(Effect.scoped)), 180_000);

  test("tags a version with its commit, not with the release tag before it", () =>
    run(({ mk, project }) =>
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
        const head = yield* git("rev-parse", "HEAD");
        const commit = String.slice(String.trim(head), 0, 12);

        const deployed = yield* mk("deploy", "prod");
        expect(deployed.output).toContain("Deployed version");
        expect(deployed.code).toBe(0);
        const versions = yield* mk("versions", "list");
        expect(versions.output).toMatch(new RegExp(`"After the release"\\s+${commit}-dirty\\s+<- \\*`));
      })), 180_000);
});
