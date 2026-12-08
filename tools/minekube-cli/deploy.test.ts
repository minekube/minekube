/**
 * `mk deploy`, `mk versions`, `mk deployments`, `mk rollback` and `mk undeploy`, and the network's instances and hosts
 * (`instances` in vite.config.ts, `mk instances`, `mk hosts`), as a developer runs them: the real CLI, in a project of
 * its own, against a local API in workerd that the test starts on a port of its own.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { FromConnector, proof, proofHeaders } from "@minekube/network/Registry";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Random, Result, Schedule, Schema, Stream, String } from "effect";
import { Hex } from "effect/encoding";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { InstanceRecord } from "@minekube/network/Instances";
import { deleteTarget } from "./instances.ts";
import { managerClient, membersOf, throwawayApi } from "./minekube-api.ts";
import { DeployProgress } from "./deploy-progress.ts";
import { deployPlan } from "./deploy.ts";
import { NeedsChoice, NeedsSetup, networkNameOf, writeTarget } from "./deploy-setup.ts";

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

/** `mk` as a developer runs it in `project`: its output, both streams, and its exit code. */
const mkIn = (project: string, env: Record<string, string>) => (...args: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [cli, ...args], { cwd: project, env: { ...env, MK_OUTPUT: "human" }, extendEnv: true, stdin: "ignore" }));
    const output = yield* Stream.mkString(Stream.decodeText(handle.all));
    const code: number = yield* handle.exitCode;
    return { code, output };
  }));

type Mk = ReturnType<typeof mkIn>;

/**
 * `mk` as a developer runs it at a terminal in `project`: it answers `answer` and Enter once `question` shows,
 * and gets what the terminal showed, without its colors and cursor moves, and the exit code.
 */
const mkAtTerminalIn = (project: string, env: Record<string, string>) => (question: string, answer: string, ...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder();
    const seen = { shown: "", answered: false };
    const child = yield* Effect.sync(() =>
      Bun.spawn([process.execPath, cli, ...args], {
        cwd: project,
        // oxlint-disable-next-line effecttsgo/process-env -- mk gets the test's environment, as the other runs do.
        env: { ...process.env, ...env, MK_OUTPUT: "human" },
        terminal: {
          cols: 160,
          rows: 40,
          data: (terminal, data) => {
            seen.shown += decoder.decode(data, { stream: true });
            if (seen.answered || !String.includes(question)(Bun.stripANSI(seen.shown))) return;
            seen.answered = true;
            terminal.write(`${answer}\r`);
          },
        },
      }));
    const code = yield* Effect.promise(() => child.exited);
    return { code, output: Bun.stripANSI(seen.shown), answered: seen.answered };
  });

/**
 * What a test gets: `mk` in a project that deploys to `network`, a network of its own, as the local API keeps its
 * state between runs; and the API's API as its admin, for what would take `mk` too long (many uploads, requests at
 * once).
 */
interface Context {
  readonly mk: Mk;
  /** `effect` as `mk` in the project runs it: the same home and API. */
  readonly asMk: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Layer.Success<ReturnType<typeof mkServices>>>>;
  readonly mkAtTerminal: ReturnType<typeof mkAtTerminalIn>;
  readonly apiUrl: string;
  readonly project: string;
  readonly network: string;
  readonly api: Effect.Success<ReturnType<typeof managerClient>>;
}

/** What `mk` gets from its process: an HTTP client, keys, and its environment `env`. */
const mkServices = (env: Record<string, string>) =>
  Layer.mergeAll(
    FetchHttpClient.layer,
    Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
  );

const run = <E>(effect: (context: Context) => Effect.Effect<void, E, BunServices.BunServices>, configOf: (network: string) => string = config) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    // In the CLI's package, so the project resolves @minekube/vite and Vite as one from `mk init` does.
    const project = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".deploy-test-" });
    const network = `deploy-test-${(yield* Random.nextIntBetween(0, 2 ** 40)).toString(36)}`;
    yield* fs.writeFileString(path.join(project, "vite.config.ts"), configOf(network));
    yield* fs.writeFileString(path.join(project, "network.ts"), "export default { says: \"one\" };\n");
    yield* fs.writeFileString(path.join(project, "bot.ts"), "export default { bot: true };\n");
    const { api, client } = yield* Effect.gen(function* () {
      const api = yield* throwawayApi(path.join(home, "api.log"));
      return { api, client: yield* managerClient(api) };
    }).pipe(
      Effect.provide([
        FetchHttpClient.layer,
        Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })),
      ]),
    );
    const env = { MINEKUBE_HOME: home, MINEKUBE_API: api };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
    const asMk = <A, E, R>(inMk: Effect.Effect<A, E, R>) => Effect.provide(inMk, mkServices(env));
    yield* effect({ asMk, mk: mkIn(project, env), mkAtTerminal: mkAtTerminalIn(project, env), apiUrl: api, project, network, api: client });
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

class InstanceFailed extends Schema.TaggedError<InstanceFailed, { readonly brand: unique symbol }>()("InstanceFailed", { reason: Schema.String }) {}

/**
 * An instance of `network` on Velocity at `version`, as its connector makes it: a key the API admits, and a
 * control channel that said hello. Connected until the scope closes; returns its id once the API lists it.
 */
const instanceOn = (apiUrl: string, api: Context["api"], network: string, version: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = Hex.encode(new Uint8Array(raw));
    yield* api.admin.admit({ payload: { id, network } });
    const at = yield* Clock.currentTimeMillis;
    const signed = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
    const headers = { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: Hex.encode(new Uint8Array(signed)) };
    const socket = yield* Effect.acquireRelease(
      Effect.callback<WebSocket, InstanceFailed>((resume) => {
        // Bun's WebSocket takes headers, which the DOM's constructor type does not know; checked as a WebSocket below.
        const made: unknown = Reflect.construct(WebSocket, [`${String.replace(apiUrl, /^http/, "ws")}/v1/connect`, { headers }]);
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
    yield* Effect.map(api.instances.list({ params: { network }, query: {} }), membersOf).pipe(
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
  test("d says what a deploy needs first: which of several targets, or a target at all", () =>
    run(({ asMk, project }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const several = yield* Effect.flip(asMk(deployPlan(project)));
        expect(Schema.is(NeedsChoice)(several)).toBe(true);
        if (Schema.is(NeedsChoice)(several)) expect(Array.map(several.targets, ({ name }) => name)).toEqual(["prod", "canary", "launch"]);
        expect((yield* asMk(deployPlan(project, Option.some("canary")))).where).toContain("channel=canary");

        const config = path.join(project, "vite.config.ts");
        const source = yield* fs.readFileString(config);
        yield* fs.writeFileString(config, String.replace(/ {6}targets: \{[^]*?\n {6}\},\n/u, "")(source));
        const none = yield* Effect.flip(asMk(deployPlan(project)));
        if (!Schema.is(NeedsSetup)(none)) return expect(none).toBeInstanceOf(NeedsSetup);
        // At the local API mk is the admin: it deploys to a network it names, so it offers to write one.
        expect(none.setup).toMatchObject({ why: "noTarget", target: "prod", owned: [], create: networkNameOf(path.basename(project)) });
        yield* writeTarget(project, { name: "prod", network: none.setup.create ?? "", selector: "*" });
        expect((yield* asMk(deployPlan(project))).target).toBe("prod");
      })), 120_000);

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
    run(({ mk, network, api }) =>
      Effect.gen(function* () {
        const first = yield* mk("deploy", "prod");
        const old = versionIn(first.output, "Deployed");
        // More versions than mk versions list shows.
        yield* Effect.forEach(Array.range(1, 60), (n) =>
          api.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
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
    run(({ network, api }) =>
      Effect.gen(function* () {
        const upload = (n: number) =>
          Effect.map(
            api.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
            ({ id }) => id,
          );
        const [w, x, y] = yield* Effect.forEach([1, 2, 3], upload, { concurrency: 1 });
        const deploy = (selector: string, revision: string) => api.admin.publish({ payload: { network, selector, revision } });
        // Each round: w, then x on its own selector, then a rollback and a deployment of y at once. In some order,
        // that is y after w (rolled back first) or x after y (deployed first); never w after y, as it was when the
        // rollback read x's assignment, the deployment came in, and the rollback assigned w over y.
        const selectors = Array.map(Array.range(1, 40), (round) => `round=${round}`);
        yield* Effect.forEach(selectors, (selector) =>
          Effect.gen(function* () {
            yield* deploy(selector, w);
            yield* deploy(selector, x);
            yield* Effect.all([api.admin.rollback({ payload: { network, selector } }), deploy(selector, y)], { concurrency: 2 });
          }), { concurrency: 8, discard: true });
        const { assignments } = yield* api.admin.revisions({ query: { network } });
        const outcomes = Array.map(selectors, (selector) => {
          const found = Array.findFirst(assignments, (assignment) => assignment.selector === selector);
          return Option.match(found, { onNone: () => "none", onSome: ({ revision, previous }) => `${revision === w ? "w" : revision === x ? "x" : "y"} after ${previous === w ? "w" : previous === x ? "x" : "y"}` });
        });
        expect(Array.filter(outcomes, (outcome) => outcome !== "y after w" && outcome !== "x after y")).toEqual([]);
      })), 180_000);

  test("warns about servers of another platform version, and refuses with --strict-versions", () =>
    run(({ mk, network, api, apiUrl }) =>
      Effect.gen(function* () {
        // Velocity says its commit and build after the version; the project builds for 4.3.1.
        const id = yield* instanceOn(apiUrl, api, network, "3.4.0-SNAPSHOT (git-8f8b3b2e-b500)");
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
          Effect.map(api.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }), ({ id }) => id),
          { concurrency: 8 });
        yield* api.admin.publish({ payload: { network, selector: "", revision: newer[0]! } });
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

  test("deploys different bundles of one project to different servers, by the target's bundles or --bundle and --selector", () =>
    run(({ mk, mkAtTerminal, project, network }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(path.join(project, "hub.ts"), "export default { says: \"hub\" };\n");

        // Each target's version holds its own bundles; the others stay out.
        const lobby = yield* mk("deploy", "lobby");
        expect(lobby.output).toMatch(/Not uploaded: hub \(velocity 4\.3\.1, \d+ KB\), which target lobby leaves out/);
        expect(lobby.output).toMatch(new RegExp(`Deployed version [0-9a-f]{12} to lobby \\(the servers stage=lobby picks in ${network}\\): lobby \\(velocity 4\\.3\\.1, \\d+ KB\\)\\n`));
        expect(lobby.code).toBe(0);
        const lobbyVersion = versionIn(lobby.output, "Deployed");
        const hub = yield* mk("deploy", "hub");
        expect(hub.code).toBe(0);
        const hubVersion = versionIn(hub.output, "Deployed");
        const versions = yield* mk("versions", "list");
        expect(versions.output).toMatch(new RegExp(`${lobbyVersion} .*  lobby \\(velocity 4\\.3\\.1\\)  .*<- stage=lobby`));
        expect(versions.output).toMatch(new RegExp(`${hubVersion} .*  hub \\(velocity 4\\.3\\.1\\)  .*<- game=arena`));

        // The same from the command line: the same bundles are the same version, here on other servers.
        const canary = yield* mk("deploy", "all", "--bundle", "hub", "--selector", "channel=canary");
        expect(canary.output).toContain(`Deployed version ${hubVersion} to the servers channel=canary picks in ${network}: hub (velocity`);
        expect(canary.code).toBe(0);
        const uploaded = yield* mk("versions", "upload", "--target", "lobby");
        expect(uploaded.output).toContain(`Uploaded version ${lobbyVersion} to ${network}: lobby (velocity`);
        const both = yield* mk("versions", "upload", "--target", "all");
        expect(both.output).toMatch(/: lobby \(velocity 4\.3\.1, \d+ KB\), hub \(velocity 4\.3\.1, \d+ KB\)\./);
        const deployments = yield* mk("deployments", "list");
        expect(deployments.output).toMatch(new RegExp(`stage=lobby\\s+${lobbyVersion}.*\\(target lobby\\)`));
        expect(deployments.output).toMatch(new RegExp(`game=arena\\s+${hubVersion}.*\\(target hub\\)`));
        expect(deployments.output).toMatch(new RegExp(`channel=canary\\s+${hubVersion}.* by [^(]+$`, "m"));
        // A selector has one deployment: --selector on one that has a deployment says which it replaces, and a bundle
        // its servers run now that the new version leaves out is refused where nobody can be asked, unless --yes.
        const shared = yield* mk("versions", "deploy", hubVersion, "--target", "all", "--selector", "stage=lobby");
        expect(shared.output).toContain(`Warning: stage=lobby has a deployment already: this replaces version ${lobbyVersion} (deployed `);
        expect(shared.output).toContain(", the deployment of target lobby.");
        expect(shared.output).toContain(`A bundle of version ${lobbyVersion}, which runs there now, is not in this one:\n  lobby (velocity 4.3.1) leaves every server stage=lobby picks in ${network} (no other deployment gives it to them)\n`);
        expect(shared.output).toContain("Deploy them too (--bundle, or the target's bundles), or --yes to take them off those servers.");
        expect(shared.code).not.toBe(0);
        const forced = yield* mk("versions", "deploy", hubVersion, "--target", "all", "--selector", "stage=lobby", "--yes");
        expect(forced.output).toContain(`Warning: A bundle of version ${lobbyVersion}, which runs there now, is not in this one:`);
        expect(forced.output).toContain(`Deployed version ${hubVersion}`);
        expect(forced.code).toBe(0);
        yield* mk("rollback", "--target", "lobby");
        // Its own selector replaces nothing to warn about; a bundle fewer than it runs is asked about the same way,
        // with --bundle as with the target's bundles, and says where another deployment keeps it.
        const everything = yield* mk("deploy", "all");
        expect(everything.code).toBe(0);
        const fewer = yield* mk("deploy", "all", "--bundle", "hub");
        expect(fewer.output).not.toContain("has a deployment already");
        expect(fewer.output).toContain(`  lobby (velocity 4.3.1) leaves every server * picks in ${network} (those stage=lobby picks keep it from there)\n`);
        expect(fewer.code).not.toBe(0);
        const config = path.join(project, "vite.config.ts");
        const declared = yield* fs.readFileString(config);
        yield* fs.writeFileString(config, String.replace('all: { network: "' + network + '", selector: "*" }', 'all: { network: "' + network + '", selector: "*", bundles: ["hub"] }')(declared));
        const shrunk = yield* mk("deploy", "all");
        expect(shrunk.output).toContain(`  lobby (velocity 4.3.1) leaves every server * picks in ${network} (those stage=lobby picks keep it from there)\n`);
        expect(shrunk.code).not.toBe(0);
        // At a terminal mk asks, and only a yes deploys.
        const question = "Take it off those servers?";
        const declined = yield* mkAtTerminal(question, "", "deploy", "all");
        expect(declined.output).toContain(`  lobby (velocity 4.3.1) leaves every server * picks in ${network} (those stage=lobby picks keep it from there)`);
        expect(declined.output).toContain("Not deployed: nothing changed.");
        expect([declined.answered, declined.code]).toEqual([true, 1]);
        const accepted = yield* mkAtTerminal(question, "y", "deploy", "all");
        expect(accepted.output).toContain(`Deployed version ${hubVersion} to all`);
        expect([accepted.answered, accepted.code]).toEqual([true, 0]);
        yield* fs.writeFileString(config, declared);
        // For a program (mk dev runs it so): each step a line of JSON, the rest on stderr.
        const json = yield* mk("deploy", "all", "--json");
        expect(json.code).toBe(0);
        const steps = yield* Effect.forEach(Array.filter(String.split(json.output, "\n"), String.startsWith("{")), (line) => Schema.decodeEffect(Schema.fromJsonString(DeployProgress))(line), { concurrency: 1 });
        expect(Array.map(steps, ({ step, target }) => [step, target])).toEqual([["built", "all"], ["deployed", "all"]]);
        expect(steps[1]?.text).toMatch(new RegExp(`^Deployed version [0-9a-f]{12} to all \\(every server in ${network}\\): lobby`));
        expect(json.output).toContain("Not uploaded: bot (client");
        yield* mk("undeploy", "all");
        const ended = yield* mk("undeploy", "all", "--selector", "channel=canary");
        expect(ended.output).toContain(`Ended the deployment of version ${hubVersion} to the servers channel=canary picks in ${network};`);
        expect(ended.output).toContain(`mk versions deploy ${hubVersion} --target all --selector channel=canary`);

        // What the command line names is checked as vite.config.ts is.
        const refused = [
          [["deploy", "all", "--bundle", "bot"], "--bundle bot runs in clients, not on a network's servers"],
          [["deploy", "all", "--bundle", "arena"], "--bundle arena is no bundle of the project; it has lobby, hub"],
          [["deploy", "all", "--selector", "channel in ("], "--selector: \"channel in (\" is no label selector"],
        ] as const;
        for (const [args, said] of refused) {
          const failed = yield* mk(...args);
          expect(failed.output).toContain(said);
          expect(failed.code).not.toBe(0);
        }
      }), (network) => `import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        lobby: { platform: "velocity", entry: "network.ts" },
        hub: { platform: "velocity", entry: "hub.ts" },
        bot: { platform: "client", entry: "bot.ts" },
      },
      velocity: { version: "4.3.1" },
      targets: {
        lobby: { network: "${network}", selector: "stage=lobby", bundles: ["lobby"] },
        hub: { network: "${network}", selector: "game=arena", bundles: ["hub"] },
        all: { network: "${network}", selector: "*" },
      },
    }),
  ],
});
`), 180_000);
});

/** A project whose network has a fixed instance, `name`, of `memoryMiB`. */
const withLobby = (memoryMiB: number, name = "lobby") => (network: string) =>
  String.replace(config(network), "      targets: {", `      instances: {
        ${name}: { platform: "paper", version: "26.3", resources: { memoryMiB: ${memoryMiB} }, labels: { "minekube.com/entry": "true" } },
      },
      targets: {`);

describe("instances and hosts", () => {
  test("mk deploy ensures the fixed instances, once a host runs the network's instances", () =>
    run(({ mk, project, network }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // No host yet: the deploy fails before it uploads, and says why.
        const noHost = yield* mk("deploy", "prod");
        expect(noHost.code).not.toBe(0);
        expect(noHost.output).toContain(`${network} has no host for instances yet: an admin grants one (mk hosts grant --network ${network} <host> ...), or remove instances from vite.config.ts`);
        expect(noHost.output).not.toContain("Deployed version");

        const granted = yield* mk("hosts", "grant", "host", "--network", network, "--max-running", "2", "--max-memory-mib", "4096");
        expect(granted.output).toContain(`host runs ${network}'s managed instances: at most 500 instances, 2 running at once, 4096 MiB of memory, 0 MiB of volumes`);
        const hosts = yield* mk("hosts", "list", "--network", network);
        expect(hosts.output).toContain("host  not connected  at most 500 instances, 2 running at once");
        const first = yield* mk("deploy", "prod");
        expect(first.code).toBe(0);
        expect(first.output).toContain(`Instance lobby in ${network}: created, asleep until a player joins (generation 1, Stopped)`);
        const again = yield* mk("deploy", "prod");
        expect(again.output).toContain(`Instance lobby in ${network}: as vite.config.ts has it (generation 1, Stopped)`);

        // A new spec replaces it: no players are on it.
        yield* fs.writeFileString(path.join(project, "vite.config.ts"), withLobby(2048)(network));
        const bigger = yield* mk("deploy", "prod");
        expect(bigger.output).toContain(`Instance lobby in ${network}: replaced with its new spec (generation 2, Stopped)`);
        const shown = yield* mk("instances", "get", "lobby", "--network", network);
        expect(shown.output).toContain("paper 26.3, 2048 MiB");
        expect(shown.output).toContain("labels minekube.com/entry=true");

        // Gone from vite.config.ts, it stays, and mk says so.
        yield* fs.writeFileString(path.join(project, "vite.config.ts"), withLobby(2048, "hub")(network));
        const hub = yield* mk("deploy", "prod");
        expect(hub.output).toContain(`Not in vite.config.ts, left as they are: lobby. mk instances delete <name> --network ${network} deletes one.`);
      }), withLobby(1024)), 180_000);

  test("mk instances manages a network's instances, its flags checked by the API's schemas", () =>
    run(({ mk, network, project, apiUrl }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const at = ["--network", network];
        yield* mk("hosts", "grant", "host", ...at, "--max-running", "1", "--max-memory-mib", "2048", "--max-instances", "1");
        const spec = ["--platform", "paper", "--version", "26.3", "--memory", "1024"];
        const invalid = yield* mk("instances", "ensure", "round-1", ...at, "--platform", "paper", "--version", "26.3", "--memory", "16", "--volume", "/data=main:5");
        expect(invalid.code).not.toBe(0);
        expect(invalid.output).toContain("spec.resources.memoryMiB: Expected a value between 256 and 65536");
        expect(invalid.output).toContain("spec.volumes./data.sizeMiB: Expected a value between 256 and 1048576");

        const ensured = yield* mk("instances", "ensure", "round-1", ...at, ...spec, "--labels", "game=bedwars", "--initially", "Stopped");
        expect(ensured.output).toContain("round-1  Stopped  generation 1, stopped");
        const other = yield* mk("instances", "ensure", "round-1", ...at, ...spec, "--cpu", "500");
        expect(other.code).not.toBe(0);
        expect(other.output).toContain("Conflict:");
        const listed = yield* mk("instances", "list", ...at, "-l", "game=bedwars");
        expect(listed.output).toMatch(/round-1\s+Stopped\s+-\s+game=bedwars/u);
        // A change at a revision the instance is no longer at is refused: someone changed it meanwhile.
        const stale = yield* mk("instances", "start", "round-1", ...at, "--if-revision", "7");
        expect(stale.code).not.toBe(0);
        expect(stale.output).toContain("Conflict:");
        const shown = yield* mk("instances", "get", "round-1", ...at);
        const revision = group(shown.output, /revision (\d+),/u);
        const started = yield* mk("instances", "start", "round-1", ...at, "--if-revision", revision);
        expect(started.output).toContain("generation 1, running");
        // The grant allows one instance.
        const second = yield* mk("instances", "ensure", "round-2", ...at, ...spec);
        expect(second.code).not.toBe(0);
        expect(second.output).toContain("OverQuota:");
        const replaced = yield* mk("instances", "replace", "round-1", ...at, "--platform", "paper", "--version", "26.3", "--memory", "2048");
        expect(replaced.output).toContain("generation 2, running");
        const stopped = yield* mk("instances", "stop", "round-1", ...at);
        expect(stopped.output).toContain("generation 2, stopped");
        const deleted = yield* mk("instances", "delete", "round-1", ...at);
        expect(deleted.output).toContain("round-1 is being deleted: its host stops and removes it; its volumes stay");
        const missing = yield* mk("instances", "get", "nothing", ...at);
        expect(missing.output).toContain(`NotFound: ${network} has no instance nothing`);

        const revoked = yield* mk("hosts", "revoke", "host", ...at);
        expect(revoked.output).toContain(`host no longer runs ${network}'s instances`);

        // Without a token the API takes, mk says what to do, in one line.
        const badToken = yield* mkIn(project, { MINEKUBE_API: apiUrl, MINEKUBE_API_TOKEN: "not-a-token" })("instances", "list", ...at);
        expect(badToken).toEqual({
          code: 1,
          output: "Error: Unauthorized: Admins only: the token is not a signed JWT. mk uses MINEKUBE_API_TOKEN while it is set, else an admin token of its own for the local API, else the session of mk login\n",
        });
        const loggedOut = yield* mkIn(project, { MINEKUBE_HOME: path.join(project, "home"), MINEKUBE_API: "https://api.example.invalid" })("instances", "list", ...at);
        expect(loggedOut).toEqual({ code: 1, output: "Error: Not logged in at https://api.example.invalid. Run mk login\n" });
      })), 120_000);
});

describe("mk instances delete", () => {
  const member = (id: string) => ({ id, labels: {}, online: true, load: { ready: true, players: 0, maxPlayers: 0 }, addrs: [] });
  const joined = (id: string): InstanceRecord => ({ _tag: "Joined", member: member(id) });
  const managed = (name: string, id?: string): InstanceRecord => ({
    _tag: "Managed",
    name,
    generation: 1,
    resourceVersion: 1,
    revision: 1,
    spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } },
    labels: {},
    desired: "Running",
    wake: "onRoute",
    phase: "Ready",
    ...(id === undefined ? {} : { member: member(id) }),
  });
  const lobby = `abcdef01${String.repeat("1", 56)}`;
  const arena = `abcdef02${String.repeat("2", 56)}`;
  const round = `abcdef03${String.repeat("3", 56)}`;
  const records = [joined(lobby), joined(arena), managed("round-1", round), managed("deadbeef")];
  const target = (ref: string) => deleteTarget({ records, ref });

  test("deletes a managed instance by its name, even one that reads as the start of a key id", () => {
    expect(target("round-1")).toEqual(Result.succeed({ _tag: "Managed", name: "round-1" }));
    expect(target("deadbeef")).toEqual(Result.succeed({ _tag: "Managed", name: "deadbeef" }));
  });

  test("takes a joined instance out by at least 8 characters of its key id that start no other", () => {
    expect(target("abcdef01")).toEqual(Result.succeed({ _tag: "Joined", id: lobby }));
    expect(target(arena)).toEqual(Result.succeed({ _tag: "Joined", id: arena }));
    expect(target("abcdef0")).toEqual(Result.fail("abcdef0 is too short a start of a key id: give at least 8 of its characters"));
    expect(target("")).toEqual(Result.fail("An empty name names no instance: give its name, or a joined instance's key id or its start as mk instances list shows it"));
    expect(target("0123abcd")).toEqual(Result.fail("No instance named 0123abcd, and no key id starts with it"));
  });

  test("refuses a start of several key ids, naming them, and never takes a managed instance's server out by its key", () => {
    const clashing = deleteTarget({ records: [joined(lobby), managed("round-1", `abcdef01${String.repeat("4", 56)}`)], ref: "abcdef01" });
    expect(clashing).toEqual(Result.fail(`abcdef01 starts 2 key ids, so it names none: give more of the one you mean\n  ${lobby}\n  abcdef01${String.repeat("4", 56)} (the server of the managed instance round-1)`));
    const both = deleteTarget({ records: [joined(lobby), joined(`abcdef01${String.repeat("5", 56)}`)], ref: "abcdef01" });
    expect(Result.isFailure(both)).toBe(true);
    expect(target("abcdef03")).toEqual(Result.fail("abcdef03 is the key of the managed instance round-1's server: delete it by its name, mk instances delete round-1"));
    expect(target(round)).toEqual(Result.fail(`${round} is the key of the managed instance round-1's server: delete it by its name, mk instances delete round-1`));
  });
});
