// What a player sees of the runtime's notices on Minestom, and who a development instance makes an operator. The test
// runs a Minestom server of its own with the probe, set up as `mk server --platform minestom` sets up the dev server
// (next to it, `minestom-notices` in the Minekube home, on a free port of this machine only), three times:
//
// 1. a development instance (MINEKUBE_DEV=1) whose MINEKUBE_DEV_OPS names the player: they spawn at permission level 4;
// 2. a development instance that names nobody: as a player of level 0 they are sent a swap and the fix as action bars,
//    which the probe reports since the client of Minestom's version logs none, and see a failure once in chat;
// 3. a server as production runs it (MINEKUBE_DEV=0): none of it.
//
// The player is Mojang's client of Minestom's Minecraft version, started by a daemon of the test's own as
// `mk client --minecraft` does, in offline mode. Run with `bun run test:e2e:minestom` from the repo root; it opens a
// window and downloads the client on the first run.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { offlineUuid, productionEnvironment } from "@minekube/cli/development";
import { javaExecutable, runtimeJar, versions } from "@minekube/cli/installation";
import { nativeAccess, prepareMinestom } from "@minekube/cli/server";
import { motd } from "@minekube/cli/status";
import * as Vite from "@minekube/alchemy/Vite";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, Stream, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** The Minecraft version Minestom speaks, as its runtime's `gradle.properties` pins Minestom (`minestomVersion`). */
const minecraft = "26.3";
const probeId = "runtime-probe";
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
/** A bundle that says it started in a system property, which the probe's report shows. */
const workingBundle = (run: string, version: string) =>
  `globalThis.minekubeBundle = { start() { Java.type("java.lang.System").setProperty("minekube.notice-probe", "${version}"); }, stop() {} };\n// ${run}\n`;
const brokenBundle = (run: string, version: string) => `throw new Error('broken on purpose');\n// ${version} ${run}\n`;

test("a development instance makes the developer an operator and sends every player the notices; production sends them none", () =>
  Effect.runPromise(Effect.gen(function* () {
    // This run's revisions are its own: a bundle written again with the same content is not reloaded.
    const run = (yield* Clock.currentTimeMillis).toString(36);
    const working = (version: string) => workingBundle(run, version);
    const broken = (version: string) => brokenBundle(run, version);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = `${yield* defaultMinestom}-notices`;
    const port = yield* freePort;
    const { minestom: version } = yield* versions;
    const runtime = yield* runtimeJar("minestom-runtime");
    const classPath = yield* prepareMinestom(directory, port, version, runtime);
    const java = yield* javaExecutable(Option.none());
    const probe = yield* Vite.bundle({ root: path.join(import.meta.dir, "probe"), entry: "minestom/game.ts", prelude: Vite.preludes.minestom });
    const report = motd("127.0.0.1", port).pipe(Effect.orElseSucceed(() => ""));
    const install = (bundle: string) => installMinestomBundle(directory, id, bundle);
    /** Installs `version` of the working bundle and waits until it started. */
    const swap = (version: string) =>
      Effect.andThen(install(working(version)), until(`${id} ${version}`, Effect.map(report, String.includes(`notice=${version}`)), 10));
    const api = yield* HttpApiClient.make(Api);

    /** Runs the server with `environment` and the probe for `body`, then stops it. */
    const serving = <A, E, R>(environment: Record<string, string>, body: Effect.Effect<A, E, R>) =>
      Effect.scoped(Effect.gen(function* () {
        yield* fs.remove(path.join(directory, "minekube/bundles", `${id}.js`), { force: true });
        yield* installMinestomBundle(directory, probeId, probe);
        const server = yield* spawner.spawn(ChildProcess.make(java, ["-Xms256M", "-Xmx1G", nativeAccess, "-cp", Array.join(classPath, ":"), "com.minekube.minestom.Launcher"], {
          cwd: directory, stdin: "ignore", env: environment, extendEnv: true, forceKillAfter: "30 seconds",
        }));
        // Stopped and gone before the next run takes its port.
        yield* Effect.addFinalizer(() => server.kill().pipe(Effect.andThen(server.exitCode), Effect.ignore));
        // Its log, which Minestom writes to the terminal only.
        yield* Effect.forkScoped(Stream.run(server.all, fs.sink(path.join(directory, "server.log"))));
        yield* until("the probe", Effect.map(report, String.includes(`probe ${revision(probe)}`)), 120);
        return yield* body;
      }));

    /** A client that joins the server's world, until the scope closes; its log. */
    const joined = Effect.gen(function* () {
      yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
      const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, minecraft } });
      yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
      const clientLog = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
      // The first run downloads the client; booting takes the better part of a minute. The probe of this run welcomed
      // them: the client's log may still be an earlier run's until it starts.
      yield* until("the welcome", Effect.map(report, String.includes(`welcomed=${player} `)), 600);
      return { clientLog };
    });

    /** Swaps, breaks twice and fixes the bundle; answers the client's chat lines of it and what the probe saw sent. */
    const swaps = (clientLog: Effect.Effect<string>, development: boolean) => Effect.gen(function* () {
      const failed = `[CHAT] ✘ ${id} failed to load: Error: broken on purpose (details in the terminal)`;
      yield* swap("second");
      if (development) yield* until("the action bar", Effect.map(report, String.includes(`${player}:✔ ${id} reloaded · ${revision(working("second"))}`)), 10);
      // A revision that fails to load, and another that fails the same way: one chat line.
      yield* install(broken("first"));
      if (development) yield* until("the failure in chat", Effect.map(clientLog, String.includes(failed)), 10);
      else yield* Effect.sleep("2 seconds"); // several sync passes
      yield* install(broken("second"));
      yield* Effect.sleep("2 seconds");
      // The fix.
      yield* swap("third");
      if (development) yield* until("the recovery", Effect.map(report, String.includes(`${player}:✔ ${id} recovered · ${revision(working("third"))}`)), 10);
      yield* Effect.sleep("1 second");
      const seen = yield* clientLog;
      const description = yield* report;
      return { chat: Array.filter(String.split(seen, "\n"), String.includes(id)), description };
    });

    // 1. The developer, named by MINEKUBE_DEV_OPS, is an operator once they spawn.
    yield* serving({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: offlineUuid(player) }, Effect.scoped(Effect.gen(function* () {
      yield* joined;
      yield* until("the operator", Effect.map(report, String.includes(`operators=${player} `)), 10);
    })));

    // 2. Nobody named: a player of level 0, sent every notice.
    const development = yield* serving({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" }, Effect.scoped(Effect.gen(function* () {
      const first = yield* report;
      expect(first).toContain("development=true");
      yield* swap("first");
      const { clientLog } = yield* joined;
      return yield* swaps(clientLog, true);
    })));
    expect(development.description).toContain("operators= ");
    expect(development.chat).toHaveLength(1);
    expect(development.chat[0]).toContain(`[CHAT] ✘ ${id} failed to load: Error: broken on purpose (details in the terminal)`);

    // 3. As production runs it: none of it.
    const production = yield* serving(productionEnvironment, Effect.scoped(Effect.gen(function* () {
      const first = yield* report;
      expect(first).toContain("development=false");
      yield* swap("first");
      const { clientLog } = yield* joined;
      return yield* swaps(clientLog, false);
    })));
    expect(production.chat).toEqual([]);
    expect(production.description).toContain("shown=");
    expect(String.includes(production.description, `${player}:`)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(Layer.mergeAll(BunServices.layer, Digest.layerWebCrypto)))))), 1_800_000);
