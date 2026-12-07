// The world renderer from a player's side: a real Minecraft client joins a world view on the Minestom dev server,
// sees its blocks, and clicks the gold block. The click must reach the view as Clicked, and the lamp the view changes
// in answer must change in the client's world: a live patch of loaded chunks.
//
// It needs the Minestom dev server, offline so a bot may join (`mk server --platform minestom`). Then
// `bun test ./apps/hub/test/world.e2e.ts` (part of `bun run test:e2e:minestom`). The client runs in a Minekube daemon started for the test.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle, defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { preludes } from "@minekube/vite/Config";
import { devAddresses } from "@minekube/vite/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

const Entry = Schema.Struct({ message: Schema.optional(Schema.Struct({ _tag: Schema.String })) });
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
    const game = yield* buildBundle(path.join(import.meta.dir, ".."), "test/world/minestom/game.ts", preludes.minestom);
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
    const bot = yield* buildBundle(import.meta.dir, "world/client/look.ts", preludes.client);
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
