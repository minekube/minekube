/**
 * What `mk` shows of a network's versions and deployments (`mk versions`, `mk deployments`, `mk rollback`, `mk undeploy`)
 * and does to them, and `mk instances`, against an API of its own, as a developer runs them: the versions and
 * deployments are made through the API, as the stack's `Deployment` resource makes them.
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

const cli = `${import.meta.dir}/cli.ts`;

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
 * What a test gets: `mk` in a folder of its own, a network of its own at an API of its own, and that API's client as
 * its admin, which makes the versions and deployments a stack's `Deployment` makes.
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

const run = <E>(effect: (context: Context) => Effect.Effect<void, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const project = yield* fs.makeTempDirectoryScoped();
    const network = `deploy-test-${(yield* Random.nextIntBetween(0, 2 ** 40)).toString(36)}`;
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

/** The version of `network` holding the bundle `says`, made as a stack's `Deployment` makes one. */
const upload = (context: Context, says: string, more: { readonly message?: string; readonly tag?: string } = {}) =>
  Effect.map(
    context.api.admin.publish({ payload: { network: context.network, bundles: [{ name: "lobby", platform: "velocity", version: "4.3.1", source: `export default { says: "${says}" };` }], ...more } }),
    ({ id }) => id,
  );

/** The version `id` deployed to the servers `selector` picks, as the stack's `Deployment` does. */
const deployTo = (context: Context, selector: string, id: string) =>
  context.api.admin.publish({ payload: { network: context.network, selector, revision: id } });

const short = (id: string) => String.slice(id, 0, 12);

describe("mk versions, deployments, rollback and undeploy", () => {
  test("lists the versions and where they run, deploys one to servers, rolls back and undeploys", () =>
    run((context) =>
      Effect.gen(function* () {
        const { mk, network } = context;
        const at = ["--network", network];
        // Nothing yet.
        const none = yield* mk("versions", "list", ...at);
        expect(none.output).toContain(`${network} has no versions yet: mk deploy uploads one`);
        const nothing = yield* mk("deployments", "list", ...at);
        expect(nothing.output).toContain(`${network} runs nothing: mk deploy deploys a version`);

        // What the stack's deployment made: a version on every server, then a newer one uploaded.
        const one = yield* upload(context, "one", { message: "First", tag: "v1" });
        yield* deployTo(context, "", one);
        const two = yield* upload(context, "two");
        const versions = yield* mk("versions", "list", ...at);
        expect(versions.code).toBe(0);
        expect(versions.output).toMatch(new RegExp(`${short(two)}.*lobby \\(velocity 4\\.3\\.1\\)`));
        expect(versions.output).toMatch(new RegExp(`${short(one)}.*lobby \\(velocity 4\\.3\\.1\\)  "First"  v1  <- \\*`));
        const listed = yield* mk("deployments", "list", ...at);
        expect(listed.output).toMatch(new RegExp(`\\*\\s+${short(one)}`));

        // The newer one deployed to every server (the only deployment), then rolled back, then forward again.
        const deployedTwo = yield* mk("versions", "deploy", short(two), ...at);
        expect(deployedTwo.code).toBe(0);
        expect(deployedTwo.output).toContain(`Deployed version ${short(two)} to every server in ${network}: lobby (velocity 4.3.1)`);
        expect((yield* mk("deployments", "list", ...at)).output).toMatch(new RegExp(`\\*\\s+${short(two)}.*before ${short(one)}`));
        const back = yield* mk("rollback", ...at);
        expect(back.output).toContain(`Rolled every server in ${network} back to version ${short(one)}`);
        const forward = yield* mk("rollback", ...at);
        expect(forward.output).toContain(`back to version ${short(two)}`);

        // Canary: a version to some servers; with two deployments a selector is named.
        const canary = yield* mk("versions", "deploy", short(one), ...at, "--selector", "channel=canary");
        expect(canary.code).toBe(0);
        const unclear = yield* mk("rollback", ...at);
        expect(unclear.code).not.toBe(0);
        expect(unclear.output).toContain(`${network} has the deployments channel=canary, *: name one with --selector`);
        const nothingBefore = yield* mk("rollback", ...at, "--selector", "channel=canary");
        expect(nothingBefore.code).not.toBe(0);
        expect(nothingBefore.output).toContain(`That selector ran no revision before ${short(one)}; name one`);
        const undeployed = yield* mk("undeploy", ...at, "--selector", "channel=canary");
        expect(undeployed.code).toBe(0);
        expect(undeployed.output).toContain(`Ended the deployment of version ${short(one)} to the servers channel=canary picks in ${network}`);
        expect(undeployed.output).toContain(`The version stays: mk versions deploy ${short(one)} --network ${network} --selector channel=canary`);
        // The deployment's history went with it: a rollback needs the version named.
        const afterUndeploy = yield* mk("rollback", ...at, "--selector", "channel=canary");
        expect(afterUndeploy.output).toContain("assigns nothing to that selector, so there is nothing to roll back");
        yield* mk("versions", "deploy", short(two), ...at, "--selector", "channel=canary");
        const named = yield* mk("rollback", short(one), ...at, "--selector", "channel=canary");
        expect(named.output).toContain(`back to version ${short(one)}`);
        yield* mk("undeploy", ...at, "--selector", "channel=canary");
        expect((yield* mk("deployments", "list", ...at)).output).not.toContain("channel=canary");

        // A version the network does not have, and a selector that is none.
        const unknown = yield* mk("versions", "deploy", "0123456789ab", ...at);
        expect(unknown.code).not.toBe(0);
        expect(unknown.output).toContain(`${network} has no revision 0123456789ab`);
        const refused = yield* mk("versions", "deploy", short(one), ...at, "--selector", "channel in (");
        expect(refused.code).not.toBe(0);
        expect(refused.output).toContain("--selector: \"channel in (\" is no label selector");
        // Every command names its network.
        const unnamed = yield* mk("versions", "list");
        expect(unnamed.code).not.toBe(0);
        expect(unnamed.output).toContain("network");
      })), 180_000);

  test("lists as JSON what a program reads", () =>
    run((context) =>
      Effect.gen(function* () {
        const one = yield* upload(context, "one");
        yield* deployTo(context, "", one);
        const json = yield* context.mk("deployments", "list", "--network", context.network, "--json");
        expect(json.code).toBe(0);
        const Listed = Schema.Record(Schema.String, Schema.Struct({ assignments: Schema.Array(Schema.Struct({ selector: Schema.String, revision: Schema.String })) }));
        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(Listed))(json.output);
        expect(decoded[context.network]?.assignments).toEqual([{ selector: "", revision: one }]);
      })), 120_000);

  test("finds a version by its short id however many versions came after it", () =>
    run((context) =>
      Effect.gen(function* () {
        const { mk, network, api } = context;
        const first = yield* upload(context, "old");
        const old = short(first);
        // More versions than mk versions list shows.
        yield* Effect.forEach(Array.range(1, 60), (n) =>
          api.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
          { concurrency: 8, discard: true });
        const versions = yield* mk("versions", "list", "--network", network);
        expect(versions.output).not.toMatch(new RegExp(`^  ${old}`, "m"));
        const again = yield* mk("versions", "deploy", old, "--network", network, "--selector", "channel=canary");
        expect(again.output).toContain(`Deployed version ${old}`);
        expect(again.code).toBe(0);
        // The whole id, for a version whose first 12 characters another one shares.
        const full = yield* mk("versions", "list", "--network", network, "--full");
        expect(full.output).toMatch(/^  [0-9a-f]{64}  /m);
      })), 180_000);

  test("rolls back in one step, so a deployment at the same time is never lost", () =>
    run(({ network, api }) =>
      Effect.gen(function* () {
        const publish = (n: number) =>
          Effect.map(
            api.admin.publish({ payload: { network, bundles: [{ name: "lobby", platform: "velocity", source: `export default ${n};` }] } }),
            ({ id }) => id,
          );
        const [w, x, y] = yield* Effect.forEach([1, 2, 3], publish, { concurrency: 1 });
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
    run((context) =>
      Effect.gen(function* () {
        const { mk, network, api, apiUrl } = context;
        const at = ["--network", network];
        // Velocity says its commit and build after the version; the version is built for 4.3.1.
        const id = yield* instanceOn(apiUrl, api, network, "3.4.0-SNAPSHOT (git-8f8b3b2e-b500)");
        const built = yield* upload(context, "one");
        yield* deployTo(context, "", built);
        const other = yield* upload(context, "two");
        const strict = yield* mk("versions", "deploy", short(other), ...at, "--strict-versions");
        expect(strict.code).not.toBe(0);
        expect(strict.output).toContain(`A server of every server in ${network} runs another platform version than the bundles were built for:`);
        expect(strict.output).toContain(`${String.slice(id, 0, 12)}  online   velocity 3.4.0-SNAPSHOT: lobby is built for 4.3.1`);
        expect(strict.output).toContain("Not deployed (strict versions)");

        const warned = yield* mk("versions", "deploy", short(other), ...at);
        expect(warned.code).toBe(0);
        expect(warned.output).toContain(`Warning: A server of every server in ${network}`);
        expect(warned.output).toContain("--strict-versions refuses instead");

        // A rollback goes to a version too: to the one named, or the one the selector ran before.
        const named = yield* mk("rollback", short(built), ...at, "--strict-versions");
        expect(named.code).not.toBe(0);
        expect(named.output).toContain("lobby is built for 4.3.1");
        const before = yield* mk("rollback", ...at, "--strict-versions");
        expect(before.code).not.toBe(0);
        expect(before.output).toContain("Not rolled back (strict versions)");
        const rolled = yield* mk("rollback", ...at);
        expect(rolled.code).toBe(0);
        expect(rolled.output).toContain(`Rolled every server in ${network} back to version ${short(built)}`);
      }).pipe(Effect.scoped)), 180_000);

  test("asks before a deploy takes a bundle off servers, and refuses where nobody can be asked, unless --yes", () =>
    run((context) =>
      Effect.gen(function* () {
        const { mk, mkAtTerminal, network, api } = context;
        const at = ["--network", network];
        const both = yield* Effect.map(
          api.admin.publish({ payload: { network, bundles: [
            { name: "lobby", platform: "velocity", version: "4.3.1", source: "export default 1;" },
            { name: "hub", platform: "velocity", version: "4.3.1", source: "export default 2;" },
          ] } }),
          ({ id }) => id,
        );
        const onlyHub = yield* Effect.map(
          api.admin.publish({ payload: { network, bundles: [{ name: "hub", platform: "velocity", version: "4.3.1", source: "export default 3;" }] } }),
          ({ id }) => id,
        );
        yield* deployTo(context, "stage=lobby", both);
        const leaving = `A bundle of version ${short(both)}, which runs there now, is not in this one:\n  lobby (velocity 4.3.1) leaves every server stage=lobby picks in ${network} (no other deployment gives it to them)\n`;
        // Nobody to ask: refused, and nothing changed.
        const refused = yield* mk("versions", "deploy", short(onlyHub), ...at, "--selector", "stage=lobby");
        expect(refused.code).not.toBe(0);
        expect(refused.output).toContain(leaving);
        expect(refused.output).toContain("Deploy them too, or --yes to take them off those servers.");
        // At a terminal mk asks, and only a yes deploys.
        const question = "Take it off those servers?";
        const declined = yield* mkAtTerminal(question, "", "versions", "deploy", short(onlyHub), ...at, "--selector", "stage=lobby");
        expect(declined.output).toContain("Not deployed: nothing changed.");
        expect([declined.answered, declined.code]).toEqual([true, 1]);
        const accepted = yield* mkAtTerminal(question, "y", "versions", "deploy", short(onlyHub), ...at, "--selector", "stage=lobby");
        expect(accepted.output).toContain(`Deployed version ${short(onlyHub)}`);
        expect([accepted.answered, accepted.code]).toEqual([true, 0]);
        // --yes says it as a warning and deploys.
        yield* deployTo(context, "stage=lobby", both);
        const forced = yield* mk("versions", "deploy", short(onlyHub), ...at, "--selector", "stage=lobby", "--yes");
        expect(forced.output).toContain(`Warning: A bundle of version ${short(both)}, which runs there now, is not in this one:`);
        expect(forced.code).toBe(0);
      })), 180_000);
});

describe("instances and hosts", () => {
  test("mk instances manages a network's instances, its flags checked by the API's schemas", () =>
    run(({ mk, network, project, apiUrl }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const at = ["--network", network];
        // Both halves of hosting: the network uses the host, and the host offers the network room.
        yield* mk("hosts", "create", "host");
        yield* mk("access", "add", "uses", "host:host", ...at);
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
          output: "Error: Unauthorized: the token is not a signed JWT. mk uses MINEKUBE_API_TOKEN while it is set, else an admin token of its own for the local API, else the session of mk login\n",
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
    priority: 0,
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
