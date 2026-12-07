// What a player sees of the runtime's notices on Paper: a real client (the Minekube client runtime, started by a
// daemon of the test's own, as `mk client` does) joins the dev server (`mk server`) as an offline player who is no
// operator, while a bundle is swapped, broken twice and fixed. On a development instance (MINEKUBE_DEV=1, which
// `mk server` sets) the player sees the swap and the fix in the action bar and the failure once in chat; on a server
// run as production runs it (`MINEKUBE_DEV=0 mk server`) they see none of it. Run with `bun run test:e2e` from the
// repo root; local only, it needs the server and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultServer, installGame } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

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

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
const workingBundle = (run: string, version: string) => `globalThis.minekubeBundle = { start() {}, stop() {} };\n// ${version} ${run}\n`;
const brokenBundle = (run: string, version: string) => `throw new Error('broken on purpose');\n// ${version} ${run}\n`;

test("a player sees bundle swaps in the action bar and a failure once in chat on a development instance, and nothing elsewhere", () =>
  Effect.runPromise(Effect.gen(function* () {
    // This run's revisions are its own: a bundle written again with the same content is not reloaded.
    const run = (yield* Clock.currentTimeMillis).toString(36);
    const working = (version: string) => workingBundle(run, version);
    const broken = (version: string) => brokenBundle(run, version);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const target = { host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" };
    const wholeLog = fs.readFileString(path.join(server, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    const before = yield* wholeLog;
    const development = String.includes(before, "Development instance (MINEKUBE_DEV=1)");
    // This run's part of the log: the revisions are the same in every run.
    const serverLog = Effect.map(wholeLog, String.slice(before.length));
    const install = (bundle: string) => installGame(server, id, bundle);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "plugins/Minekube/games", `${id}.js`), { force: true }).pipe(Effect.ignore));
    yield* install(working("first"));
    yield* until(`${id} installed`, Effect.map(serverLog, String.includes(` ${id} (${revision(working("first"))})`)), 30);

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${properties.get("server-port")}` } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const clientLog = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    // Booting the client takes the better part of a minute, longer when it downloads Minecraft first.
    yield* until(`${player} joined`, Effect.map(serverLog, String.includes(`${player} joined the game`)), 600);
    // No operator, whatever an earlier run made them: on a development instance everyone sees the notices.
    yield* rcon(target, `deop ${player}`);
    const seen = Effect.map(clientLog, (text) => Array.filter(String.split(text, "\n"), String.includes(id)));

    // A swap.
    yield* install(working("second"));
    yield* until("the reload", Effect.map(serverLog, String.includes(`Reloaded ${id} (${revision(working("second"))})`)), 10);
    if (development) yield* until("the action bar", Effect.map(clientLog, String.includes(`[ACTION BAR] ✔ ${id} reloaded · ${revision(working("second"))}`)), 10);

    // A revision that fails to load, and another that fails the same way: one chat line.
    yield* install(broken("first"));
    yield* until("the rejection", Effect.map(serverLog, String.includes(`${id}: bundle rejected`)), 10);
    const failed = `[CHAT] ✘ ${id} failed to load: Error: broken on purpose (details in the terminal)`;
    if (development) yield* until("the failure in chat", Effect.map(clientLog, String.includes(failed)), 10);
    yield* install(broken("second"));
    yield* until("the second rejection", Effect.map(serverLog, (text) => String.split(text, `${id}: bundle rejected`).length > 2), 10);

    // The fix.
    yield* install(working("third"));
    yield* until("the recovery", Effect.map(serverLog, String.includes(`Reloaded ${id} (${revision(working("third"))})`)), 10);
    if (development) yield* until("the recovery in the action bar", Effect.map(clientLog, String.includes(`[ACTION BAR] ✔ ${id} recovered · ${revision(working("third"))}`)), 10);
    // What else reaches the client comes within a second of a notice; nothing more did.
    yield* Effect.sleep("1 second");
    const lines = yield* seen;
    if (development) {
      expect(Array.filter(lines, String.includes(failed))).toHaveLength(1);
      expect(Array.filter(lines, String.includes("[CHAT]"))).toHaveLength(1);
    } else {
      expect(lines).toEqual([]);
    }
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
