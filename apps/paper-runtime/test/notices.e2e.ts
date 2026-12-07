// What a player sees of the runtime's notices on Paper, and who a development instance makes an operator. The test
// runs a Paper server of its own, set up as `mk server` sets up the dev server (next to it, `server-notices` in the
// Minekube home, on free ports of this machine only), three times:
//
// 1. a development instance (MINEKUBE_DEV=1) whose MINEKUBE_DEV_OPS names the player: joining makes them an operator;
// 2. a development instance that names nobody: they are none any more, before anyone joins, and as a player of no
//    rank they see a swap and the fix in the action bar and a failure once in chat;
// 3. a server as production runs it (MINEKUBE_DEV=0): they see none of it.
//
// The player is a real client (the Minekube client runtime, started by a daemon of the test's own, as `mk client`
// does) in offline mode. Run with `bun run test:e2e` from the repo root; local only, it needs Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultServer, installGame } from "@minekube/cli/dev";
import { offlineUuid, productionEnvironment } from "@minekube/cli/development";
import { javaExecutable, runtimeJar } from "@minekube/cli/installation";
import { nativeAccess, preparePaper } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, String } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

const id = "notice-probe";
const player = "NoticeWatcher";

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <E, R>(waitingFor: string, check: Effect.Effect<boolean, E, R>, seconds: number) =>
  check.pipe(
    Effect.filterOrFail((done) => done, () => NotYet.make({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

/** A port nothing on this machine listens on right now. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
const workingBundle = (run: string, version: string) => `globalThis.minekubeBundle = { start() {}, stop() {} };\n// ${version} ${run}\n`;
const brokenBundle = (run: string, version: string) => `throw new Error('broken on purpose');\n// ${version} ${run}\n`;

test("a development instance makes the developer an operator and no longer once it names nobody, and shows every player the notices; production shows them none", () =>
  Effect.runPromise(Effect.gen(function* () {
    // This run's revisions are its own: a bundle written again with the same content is not reloaded.
    const run = (yield* Clock.currentTimeMillis).toString(36);
    const working = (version: string) => workingBundle(run, version);
    const broken = (version: string) => brokenBundle(run, version);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const devServer = yield* defaultServer;
    const directory = `${devServer}-notices`;
    const port = yield* freePort;
    const rconPort = yield* freePort;
    // The EULA as the dev server has it: accepted there, by a person.
    const eula = yield* fs.exists(path.join(devServer, "eula.txt"));
    const java = yield* javaExecutable(Option.none());
    const runtime = yield* runtimeJar("paper-runtime");
    const jar = yield* preparePaper(directory, { port, rconPort, motd: "Minekube notices test" }, runtime, eula, devServer);
    const log = fs.readFileString(path.join(directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    const ops = fs.readFileString(path.join(directory, "ops.json")).pipe(Effect.orElseSucceed(() => "[]"));
    const uuid = offlineUuid(player);
    const install = (bundle: string) => installGame(directory, id, bundle);
    const api = yield* HttpApiClient.make(Api);

    /** Runs the server with `environment` for `body`, then stops it as Ctrl-C does. */
    const serving = <A, E, R>(environment: Record<string, string>, body: Effect.Effect<A, E, R>) =>
      Effect.scoped(Effect.gen(function* () {
        yield* fs.remove(path.join(directory, "logs/latest.log"), { force: true });
        yield* fs.remove(path.join(directory, "plugins/Minekube/games", `${id}.js`), { force: true });
        const server = yield* spawner.spawn(ChildProcess.make(java, ["-Xms256M", "-Xmx1G", nativeAccess, "-jar", jar, "--nogui"], {
          cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore", env: environment, extendEnv: true, forceKillAfter: "30 seconds",
        }));
        // Stopped and gone, its world saved, before the next run takes its port.
        yield* Effect.addFinalizer(() => server.kill().pipe(Effect.andThen(server.exitCode), Effect.ignore));
        yield* until("the server", Effect.map(log, String.includes("Done (")), 180);
        return yield* body;
      }));

    /** A client that joins the server, until the scope closes. */
    const joined = Effect.gen(function* () {
      yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
      const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}` } });
      yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
      // Booting the client takes the better part of a minute, longer when it downloads Minecraft first.
      yield* until(`${player} joined`, Effect.map(log, String.includes(`${player} joined the game`)), 600);
      return { clientLog: fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => "")) };
    });

    /** Swaps, breaks twice and fixes the bundle, and answers what the client's log says of it. */
    const swaps = (clientLog: Effect.Effect<string>, development: boolean) => Effect.gen(function* () {
      const failed = `[CHAT] ✘ ${id} failed to load: Error: broken on purpose (details in the terminal)`;
      yield* install(working("second"));
      yield* until("the reload", Effect.map(log, String.includes(`Reloaded ${id} (${revision(working("second"))})`)), 10);
      if (development) yield* until("the action bar", Effect.map(clientLog, String.includes(`[ACTION BAR] ✔ ${id} reloaded · ${revision(working("second"))}`)), 10);
      // A revision that fails to load, and another that fails the same way: one chat line.
      yield* install(broken("first"));
      yield* until("the rejection", Effect.map(log, String.includes(`${id}: bundle rejected`)), 10);
      if (development) yield* until("the failure in chat", Effect.map(clientLog, String.includes(failed)), 10);
      yield* install(broken("second"));
      yield* until("the second rejection", Effect.map(log, (text) => String.split(text, `${id}: bundle rejected`).length > 2), 10);
      // The fix.
      yield* install(working("third"));
      yield* until("the fix", Effect.map(log, String.includes(`Reloaded ${id} (${revision(working("third"))})`)), 10);
      if (development) yield* until("the recovery in the action bar", Effect.map(clientLog, String.includes(`[ACTION BAR] ✔ ${id} recovered · ${revision(working("third"))}`)), 10);
      // What else reaches the client comes within a second of a notice; nothing more did.
      yield* Effect.sleep("1 second");
      const seen = yield* clientLog;
      return Array.filter(String.split(seen, "\n"), String.includes(id));
    });

    // 1. The developer, named by MINEKUBE_DEV_OPS, is an operator once they join.
    yield* serving({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: uuid }, Effect.scoped(Effect.gen(function* () {
      yield* joined;
      yield* until("the operator", Effect.map(log, String.includes(`Made ${player} an operator: MINEKUBE_DEV_OPS names them`)), 10);
      const operators = yield* ops;
      const recorded = yield* fs.readFileString(path.join(directory, "plugins/Minekube/dev-ops"));
      expect(operators).toContain(uuid);
      expect(recorded).toContain(uuid);
    })));

    // 2. Nobody named: no operator any more, as soon as the server is up; every player sees the notices.
    const development = yield* serving({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" }, Effect.scoped(Effect.gen(function* () {
      const started = yield* log;
      const operators = yield* ops;
      const recorded = yield* fs.exists(path.join(directory, "plugins/Minekube/dev-ops"));
      expect(started).toContain(`${player} is no operator any more: MINEKUBE_DEV_OPS no longer names them`);
      expect(operators).not.toContain(uuid);
      expect(recorded).toBe(false);
      yield* install(working("first"));
      yield* until(`${id} installed`, Effect.map(log, String.includes(` ${id} (${revision(working("first"))})`)), 30);
      const { clientLog } = yield* joined;
      return yield* swaps(clientLog, true);
    })));
    expect(Array.filter(development, String.includes("[CHAT]"))).toHaveLength(1);

    // 3. As production runs it: none of it.
    const production = yield* serving(productionEnvironment, Effect.scoped(Effect.gen(function* () {
      const started = yield* log;
      expect(started).not.toContain("Development instance");
      yield* install(working("first"));
      yield* until(`${id} installed`, Effect.map(log, String.includes(` ${id} (${revision(working("first"))})`)), 30);
      const { clientLog } = yield* joined;
      return yield* swaps(clientLog, false);
    })));
    expect(production).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(Layer.mergeAll(BunServices.layer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto)))))), 1_800_000);
