// The hub's view from a player's side: a real Minecraft client joins the hub on the Minestom dev server, sees the
// key the view floats ahead of the arrival, and clicks it. The click must reach the view as LoginRequested, the hub
// must get a code from the Minekube API (LoginIssued), and the client must open the dialog that shows it. Then the
// bot presses "New code": the hub asks again, and the client must show the dialog anew, while the code comes and
// with it, without dropping its connection.
//
// It needs the Minestom dev server as the API's login server, offline so a bot may join:
// `mk server --platform minestom --login-server`. Then `bun run test:e2e:minestom` from the repo root. The client
// runs in a Minekube daemon started for the test, used through its API like `mk client` does; the first run
// downloads it.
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

/** A line of the hub's recording, as far as this test reads it. */
const Entry = Schema.Struct({ message: Schema.optional(Schema.Struct({ _tag: Schema.String })) });
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

const id = "hub";
const player = "HubBot";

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

test("a player clicks the key the hub's view floats, gets the login dialog, and a new code in it", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const project = path.join(import.meta.dir, "..");
    const hub = yield* buildBundle(project, "src/game.ts", preludes.minestom);
    // Each start of a revision records its messages in a file of its own, named by the revision: the one that is new.
    const recordings = path.join(server, "minekube/recordings", id);
    const listed = fs.readDirectory(recordings).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const before = yield* listed;
    yield* installMinestomBundle(server, id, hub);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    const recording = yield* until(
      "the hub's revision",
      Effect.map(listed, (files) =>
        Option.getOrUndefined(Array.findFirst(files, (file) => String.endsWith(file, `-${revision(hub)}.ndjson`) && !Array.contains(before, file)))),
      60,
    );

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const bot = yield* buildBundle(import.meta.dir, "bot/client/click.ts", preludes.client);
    const started = yield* Clock.currentTimeMillis;
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, bundles: { click: bot } } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const log = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));

    // The first run downloads the client; booting takes the better part of a minute.
    // The bot says when it looked, so a log an earlier run left does not count.
    const screen = yield* until(
      "the bot's click",
      Effect.map(log, (text) =>
        Option.getOrUndefined(Option.flatMap(String.match(text, /hub-e2e at (\d+) screen (.+) new code (.+)/), (match) => (Number(match[1]) >= started ? Option.fromUndefinedOr(`${match[2]} | ${match[3]}`) : Option.none())))),
      600,
    );
    // The recording is written behind the game: read it until the code is in it, or for 15 s.
    const read = Effect.map(
      fs.readFileString(path.join(recordings, recording)),
      (text) =>
        Array.filter(
          Array.flatMap(String.split(text, "\n"), (line) => Option.toArray(Option.flatMap(decodeEntry(line), (entry) => Option.fromUndefinedOr(entry.message?._tag)))),
          (tag) => tag === "Joined" || tag === "LoginRequested" || tag === "NewCodeRequested" || tag === "LoginIssued",
        ),
    );
    const flow = yield* until("the new code in the recording", Effect.map(read, (tags) => (Array.filter(tags, (tag) => tag === "LoginIssued").length >= 2 ? tags : undefined)), 15).pipe(
      Effect.catchTag("NotYet", () => read),
    );
    expect(flow).toEqual(["Joined", "LoginRequested", "LoginIssued", "NewCodeRequested", "LoginIssued"]);
    expect(screen).toBe("dialog: Log in to mk | dialog: Log in to mk");
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
