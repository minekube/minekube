// Players for the wall's player-view tests (`*.e2e.ts`): real Minecraft clients in a Minekube daemon started for
// the test, each with the viewer bundle (`client/viewer.ts`), which records the maps it sees. A test waits only for
// what the client bundles record, and for what the player reads in chat, never for time.
import { BunHttpServer } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import * as Vite from "@minekube/alchemy/Vite";
import { Array, Effect, FileSystem, Layer, Order, Path, PubSub, Schema, Stream, String, SubscriptionRef } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { grid, toolbar } from "./src/BrowserWall.ts";

/** The page's and the toolbar's maps of the wall. */
export const page = (tiles: ReadonlyArray<string>) => Array.drop(tiles, grid.columns * toolbar.rows);
export const toolbarOf = (tiles: ReadonlyArray<string>) => Array.take(tiles, grid.columns * toolbar.rows);

/** Which maps differ between two looks. */
export const changed = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) =>
  Array.flatMap(after, (tile, index) => (tile === before[index] ? [] : [index]));

const SawTiles = Schema.TaggedStruct("SawTiles", { tiles: Schema.Array(Schema.String) });
const decodeSawTiles = Schema.decodeUnknownOption(SawTiles);

/** What a server recorded: a message from a player, and the Commands it issued. */
const Entry = Schema.Struct({
  _tag: Schema.String,
  at: Schema.optional(Schema.Finite),
  message: Schema.optional(Schema.Struct({
    _tag: Schema.String,
    player: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  })),
  commands: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Struct({ to: Schema.optional(Schema.String) })) }))),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

/** The Updates the server recorded in `directory` since `since`. */
export const recordedSince = Effect.fn("recordedSince")(function* (directory: string, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: (typeof Entry.Type)[] = [];
  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    const text = yield* fs.readFileString(path.join(directory, name));
    for (const line of String.split(text, "\n")) {
      const entry = decodeEntry(line);
      if (entry._tag === "Some" && entry.value._tag === "Update" && (entry.value.at ?? 0) >= since) entries.push(entry.value);
    }
  }
  return Array.sort(entries, Order.mapInput(Order.Number, (entry: typeof Entry.Type) => entry.at ?? 0));
});

/** A daemon on a free port for the test, and the HttpClient that reaches it. */
export const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** How long the maps must stay the same to count as drawn: the page's frames have no last one. */
const quiet = "3 seconds";

/** What a player reads in chat, from the client's log. */
const chatLine = /\[CHAT\] (.*)$/;

/** Players who join the server at `address`, such as `localhost:25569`, and what they can do and see there. */
export const players = Effect.fn("players")(function* (address: string) {
  const path = yield* Path.Path;
  const project = import.meta.dir;
  const bundle = (file: string) => Vite.bundle({ root: project, entry: path.join(project, "client", file), prelude: "@minekube/client/prelude" });
  const viewer = yield* bundle("viewer.ts");
  const screenshot = yield* bundle("screenshot.ts");
  const api = yield* HttpApiClient.make(Api);

  /** A player: the maps its viewer reported last, what each of its bundles recorded, and its chat so far. */
  const join = Effect.fn("join")(function* (name: string) {
    const tiles = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
    const chat = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
    const recorded = yield* PubSub.unbounded<{ readonly bundle: string; readonly message: unknown }>();
    yield* api.clients.create({ payload: { name, server: address, bundles: { "wall-viewer": viewer } } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name } }).pipe(Effect.ignore));
    const events = yield* api.clients.events({ params: { name } });
    yield* events.pipe(
      Stream.runForEach((event) => {
        if (event._tag === "State" && (event.state === "exited" || event.state === "failed")) {
          return Effect.die(new Error(`${name}'s client ${event.state}: ${event.message ?? event.exitCode}`));
        }
        if (event._tag === "Log") {
          const said = chatLine.exec(event.line)?.[1];
          return said === undefined ? Effect.void : SubscriptionRef.update(chat, Array.append(said));
        }
        if (event._tag !== "Recorded" || event.frame._tag !== "Update") return Effect.void;
        const saw = decodeSawTiles(event.frame.message);
        return Effect.andThen(
          saw._tag === "Some" ? SubscriptionRef.set(tiles, saw.value.tiles) : Effect.void,
          PubSub.publish(recorded, { bundle: event.bundle, message: event.frame.message }),
        );
      }),
      Effect.forkScoped,
    );
    return { name, tiles, chat, recorded };
  });
  type Player = Effect.Success<ReturnType<typeof join>>;

  /** The maps once they show all of the wall, match `when`, and stayed the same for a while: the page drawn. */
  const settledWhen = (player: Player, when: (tiles: ReadonlyArray<string>) => boolean, waitingFor: string) =>
    SubscriptionRef.changes(player.tiles).pipe(
      Stream.filter((tiles) => tiles.length > 0 && !tiles.includes("none") && when(tiles)),
      Stream.debounce(quiet),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.timeoutOrElse({ duration: "3 minutes", orElse: () => Effect.die(new Error(`${player.name}: ${waitingFor}`)) }),
      Effect.orDie,
    );
  const settled = (player: Player) => settledWhen(player, () => true, "the wall never settled");
  /** The settled maps once they differ from `before`: what an action changed. */
  const changedFrom = (player: Player, before: ReadonlyArray<string>) =>
    settledWhen(player, (tiles) => Array.join(tiles, ",") !== Array.join(before, ","), "the wall did not change");

  /** The player's chat once it has `count` lines that `match`. */
  const told = (player: Player, match: (line: string) => boolean, count = 1) =>
    SubscriptionRef.changes(player.chat).pipe(
      Stream.map(Array.filter(match)),
      Stream.filter((lines) => lines.length >= count),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.die(new Error(`${player.name} was not told it ${count} times`)) }),
      Effect.orDie,
    );

  /** Installs a bundle into a player's client and waits for the first thing it records: what it did. */
  const run = (player: Player, id: string, code: string) =>
    Effect.scoped(Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(player.recorded);
      yield* api.bundles.install({ params: { name: player.name, bundle: id }, payload: code });
      return yield* Stream.fromSubscription(subscription).pipe(
        Stream.filter((recorded) => recorded.bundle === id),
        Stream.runHead,
        Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.die(new Error(`${player.name}'s ${id} recorded nothing`)) }),
      );
    }));
  /** An action bundle, its id new each time so it runs again. */
  let actions = 0;
  const act = (player: Player, action: string) => run(player, `wall-action-${++actions}`, action);
  /** What the player sees, in `.dev/clients/<name>/screenshots/browser-wall-<step>.png`, to look at by eye. */
  const look = (player: Player, step: string) => run(player, `browser-wall-${step}`, screenshot);

  return { api, bundle, join, settled, changedFrom, told, run, act, look };
});
