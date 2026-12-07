// What a player sees of the runtime's notices on Minestom: Mojang's client of Minestom's Minecraft version, started by a
// daemon of the test's own as `mk client --minecraft` does, joins the probe's world on the Minestom dev server
// (`mk server --platform minestom`) as an offline player of permission level 0, while another bundle is swapped, broken
// twice and fixed. On a development instance (MINEKUBE_DEV=1, which `mk server` sets) the player is sent the swap and
// the fix as action bars, which the probe reports since that client logs none, and sees the failure once in chat; on a
// server run as production runs it (`MINEKUBE_DEV=0 mk server --platform minestom`) none of it. Run with
// `bun run test:e2e:minestom` from the repo root; it opens a window and downloads the client on the first run.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle, defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { motd } from "@minekube/cli/status";
import { preludes } from "@minekube/vite/Config";
import { devAddresses } from "@minekube/vite/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** The Minecraft version Minestom speaks, as its runtime's `gradle.properties` pins Minestom (`minestomVersion`). */
const minecraft = "26.2";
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

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
/** A bundle that says it started in a system property, which the probe's report shows. */
const workingBundle = (run: string, version: string) =>
  `globalThis.minekubeBundle = { start() { Java.type("java.lang.System").setProperty("minekube.notice-probe", "${version}"); }, stop() {} };\n// ${run}\n`;
const brokenBundle = (run: string, version: string) => `throw new Error('broken on purpose');\n// ${version} ${run}\n`;

test("a player is sent bundle swaps as action bars and sees a failure once in chat on a development instance, and nothing elsewhere", () =>
  Effect.runPromise(Effect.gen(function* () {
    // This run's revisions are its own: a bundle written again with the same content is not reloaded.
    const run = (yield* Clock.currentTimeMillis).toString(36);
    const working = (version: string) => workingBundle(run, version);
    const broken = (version: string) => brokenBundle(run, version);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const probe = yield* buildBundle(path.join(import.meta.dir, "probe"), "minestom/game.ts", preludes.minestom);
    yield* installMinestomBundle(server, probeId, probe);
    yield* Effect.addFinalizer(() =>
      Effect.forEach([probeId, id], (bundle) => fs.remove(path.join(server, "minekube/bundles", `${bundle}.js`), { force: true }), { concurrency: 1, discard: true }).pipe(Effect.ignore)
    );
    const report = motd("127.0.0.1", port).pipe(Effect.orElseSucceed(() => ""));
    yield* until("the probe", Effect.map(report, String.includes(`probe ${revision(probe)}`)), 30);
    const first = yield* report;
    const development = String.includes(first, "development=true");
    const install = (bundle: string) => installMinestomBundle(server, id, bundle);
    /** Installs `version` of the working bundle and waits until it started. */
    const swap = (version: string) =>
      Effect.andThen(install(working(version)), until(`${id} ${version}`, Effect.map(report, String.includes(`notice=${version}`)), 10));
    yield* swap("first");

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, minecraft } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const clientLog = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    // The first run downloads the client; booting takes the better part of a minute.
    yield* until("the welcome", Effect.map(clientLog, String.includes(`[CHAT] Welcome to the Minestom probe ${revision(probe)}`)), 600);

    // A swap.
    yield* swap("second");
    if (development) yield* until("the action bar", Effect.map(report, (text) => String.includes(text, `${player}:✔ ${id} reloaded · ${revision(working("second"))}`)), 10);

    // A revision that fails to load, and another that fails the same way: one chat line.
    const failed = `[CHAT] ✘ ${id} failed to load: Error: broken on purpose (details in the terminal)`;
    yield* install(broken("first"));
    if (development) yield* until("the failure in chat", Effect.map(clientLog, String.includes(failed)), 10);
    else yield* Effect.sleep("2 seconds"); // several sync passes
    yield* install(broken("second"));
    yield* Effect.sleep("2 seconds");

    // The fix.
    yield* swap("third");
    if (development) yield* until("the recovery", Effect.map(report, (text) => String.includes(text, `${player}:✔ ${id} recovered · ${revision(working("third"))}`)), 10);
    yield* Effect.sleep("1 second");
    const finalLog = yield* clientLog;
    const chat = Array.filter(String.split(finalLog, "\n"), String.includes(id));
    if (development) {
      expect(chat).toHaveLength(1);
      expect(chat[0]).toContain(failed);
    } else {
      expect(chat).toEqual([]);
      const description = yield* report;
      expect(description).toContain("shown=");
      expect(String.includes(description, `${player}:`)).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
