// The world renderer from a player's side: a real Minecraft client joins a world view on the Minestom dev server,
// sees its blocks, and clicks the gold block. The click must reach the view as Clicked, and the lamp the view changes
// in answer must change in the client's world: a live patch of loaded chunks. Another client logs in as a large world
// starts to render, and must be let in and spawn between the render's slices, before its last block.
//
// It needs the Minestom dev server, offline so a bot may join (`mk server --platform minestom`). Then
// `bun test ./apps/networks/hub/test/world.e2e.ts` (part of `bun run test:e2e:minestom`). The client runs in a Minekube daemon started for the test.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

const Entry = Schema.Struct({
  message: Schema.optional(Schema.Struct({
    _tag: Schema.String,
    name: Schema.optional(Schema.String),
    ok: Schema.optional(Schema.Boolean),
    saw: Schema.optional(Schema.String),
    median: Schema.optional(Schema.Finite),
  })),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

const id = "world-e2e";
const player = "WorldBot";

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds: number) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => NotYet.make({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);

test("a player sees the world view's blocks, clicks one, and sees the view's answer patched into loaded chunks", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const game = yield* Vite.bundle({ root: path.join(import.meta.dir, ".."), entry: "test/world/minestom/game.ts", prelude: Vite.preludes.minestom });
    const recordings = path.join(server, "minekube/recordings", id);
    const listed = fs.readDirectory(recordings).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const before = yield* listed;
    yield* installMinestomBundle(server, id, game);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    const recording = yield* until(
      "the game's revision",
      Effect.map(listed, (files) =>
        Option.getOrUndefined(Array.findFirst(files, (file) => String.endsWith(file, `-${revision(game)}.ndjson`) && !Array.contains(before, file)))),
      60,
    );

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const bot = yield* Vite.bundle({ root: import.meta.dir, entry: "world/client/look.ts", prelude: Vite.preludes.client });
    const started = yield* Clock.currentTimeMillis;
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, bundles: { look: bot } } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const log = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    const seen = (what: "before" | "after") =>
      Effect.map(log, (text) =>
        Option.getOrUndefined(Option.flatMap(String.match(text, new RegExp(`world-e2e at (\\d+) ${what} (\\S+)`)), (match) =>
          Number(match[1]) >= started ? Option.fromUndefinedOr(match[2]) : Option.none())));
    const lamp = yield* until("the bot in the world", seen("before"), 600);
    const changed = yield* until("the bot's click", seen("after"), 60);
    expect(lamp).toBe("Block{minecraft:white_concrete}");
    expect(changed).toBe("Block{minecraft:lime_concrete}");
    const tags = yield* Effect.map(fs.readFileString(path.join(recordings, recording)), (text) =>
      Array.flatMap(String.split(text, "\n"), (line) => Option.toArray(Option.flatMap(decodeEntry(line), (entry) => Option.fromUndefinedOr(entry.message?._tag)))));
    expect(Array.contains(tags, "Clicked")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);

/** The messages of `id`'s newest recording made of `bundle`, from the dev server's `server` directory. */
const installed = (server: string, id: string, bundle: string, path: Path.Path, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    const recordings = path.join(server, "minekube/recordings", id);
    const listed = fs.readDirectory(recordings).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const before = yield* listed;
    yield* installMinestomBundle(server, id, bundle);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    const recording = yield* until(
      "the bundle's revision",
      Effect.map(listed, (files) =>
        Option.getOrUndefined(Array.findFirst(files, (file) => String.endsWith(file, `-${revision(bundle)}.ndjson`) && !Array.contains(before, file)))),
      60,
    );
    return {
      messages: Effect.map(fs.readFileString(path.join(recordings, recording)).pipe(Effect.orElseSucceed(() => "")), (text) =>
        Array.flatMap(String.split(text, "\n"), (line) => Option.toArray(Option.flatMap(decodeEntry(line), (entry) => Option.fromUndefinedOr(entry.message))))),
    };
  });

test("a player who logs in as a large world starts to render is let in, and spawns while its blocks still come", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const bundle = yield* Vite.bundle({ root: path.join(import.meta.dir, ".."), entry: "test/world/minestom/join.ts", prelude: Vite.preludes.minestom });
    const { messages } = yield* installed(server, "world-join", bundle, path, fs);
    const api = yield* HttpApiClient.make(Api);
    const joiner = "JoinBot";
    yield* api.clients.remove({ params: { name: joiner } }).pipe(Effect.ignore);
    yield* api.clients.create({ payload: { name: joiner, server: `localhost:${port}` } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: joiner } }).pipe(Effect.ignore));
    // The render starts with the login; the player is set up between its slices and spawns before its last.
    const spawned = yield* until("the player's spawn", Effect.map(messages, (all) => Option.getOrUndefined(Array.findFirst(all, (message) => message._tag === "Spawned"))), 600);
    expect({ ok: spawned.ok, saw: spawned.saw }).toEqual({ ok: true, saw: expect.any(globalThis.String) });
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);

const checks = [
  "block entity",
  "chunk loaded after a live change",
  "chunk generated during a live change",
  "chunk made while the bundle thread is busy",
  "chunk made without the surface's generator",
  "beyond the height",
  "the instance's own generator",
];

test("the world surface on Minestom: block entities, chunks loaded late or made while the bundle is busy, the dimension's height, another generator", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const bundle = yield* Vite.bundle({ root: path.join(import.meta.dir, ".."), entry: "test/world/minestom/checks.ts", prelude: Vite.preludes.minestom });
    const { messages } = yield* installed(server, "world-checks", bundle, path, fs);
    const checked = yield* until(
      "every check",
      Effect.map(messages, (all) => {
        const reports = Array.filter(all, (message) => message._tag === "Checked");
        return reports.length >= checks.length ? reports : undefined;
      }),
      120,
    );
    for (const name of checks) {
      const report = Array.findFirst(checked, (message) => message.name === name);
      expect(Option.map(report, (message) => ({ name: message.name, ok: message.ok, saw: message.saw }))).toEqual(Option.some({ name, ok: true, saw: expect.any(globalThis.String) }));
    }
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))), 300_000);

/**
 * The renderer's numbers on Minestom, each bound about ten times what PERF.md measured on an M-series Mac, so a
 * regression of an order of magnitude fails and a busy machine does not.
 */
const bounds: ReadonlyArray<readonly [string, number]> = [
  ["swap: whole flush (view, diff, host)", 80],
  ["re-render, nothing changed: whole flush", 5],
  ["renderer: palette writes under the chunk locks", 20],
  ["renderer: packets", 5],
  // A tick is 50 ms: the swap must not hold one up.
  ["renderer: longest server tick around the swap", 50],
];

test("the renderer's numbers on Minestom stay within an order of magnitude of PERF.md's", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const bundle = yield* Vite.bundle({ root: path.join(import.meta.dir, ".."), entry: "test/world/minestom/bench.ts", prelude: Vite.preludes.minestom });
    const { messages } = yield* installed(server, "world-bench", bundle, path, fs);
    const measured = yield* until(
      "the bench",
      Effect.map(messages, (all) => {
        const found = Array.filter(all, (message) => message._tag === "Measured");
        return Array.some(found, (message) => message.name === "generate renderer, generate") ? found : undefined;
      }),
      600,
    );
    const median = (name: string) => Option.flatMap(Array.findFirst(measured, (message) => message.name === name), (message) => Option.fromUndefinedOr(message.median));
    for (const [name, bound] of bounds) expect({ name, within: Option.exists(median(name), (value) => value < bound) }).toEqual({ name, within: true });
    // The first world as fast as a generator alone: relative, as both slow down alike on a busy machine.
    const ratio = Option.zipWith(median("generate renderer, generate"), median("generate alone"), (renderer, alone) => renderer / alone);
    expect({ generate: Option.exists(ratio, (value) => value < 5) }).toEqual({ generate: true });
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))), 900_000);
