// The wall from two players' view: two real Minecraft clients join the running dev server (`mk server`, with
// `mk dev examples/browser-wall` and the Kitesurf container on 127.0.0.1:8787), each sees their own page on the
// same wall, one clicks the button and the other scrolls the list, and each sees only their own change, down to
// which maps changed. Then one leaves and the other keeps scrolling, opens the page again with `/browse`, goes back
// and forward with the toolbar, and opens an address through the address bar's dialog. The clients run in a
// Minekube daemon started for the test. Both sides are read from their recordings: the client bundles record what
// they saw and did (`client/WallViewer.ts`), which is all the test waits for, and the server's recording says
// what the game made of each press. Run with `bun run test:e2e`. Local only.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle, defaultServer } from "@minekube/cli/dev";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Order, Path, PubSub, Schema, Stream, String, SubscriptionRef } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { grid, toolbar } from "./src/BrowserWall.ts";
import { rows } from "./src/page.ts";

/** The maps of the test page's button, below the toolbar, and of its list; and the page's and toolbar's maps. */
const button = Array.makeBy(grid.columns, (index) => grid.columns * (toolbar.rows + rows.button) + index);
const list = Array.makeBy(grid.columns * (grid.rows - toolbar.rows - rows.list), (index) => grid.columns * (toolbar.rows + rows.list) + index);
const page = (tiles: ReadonlyArray<string>) => Array.drop(tiles, grid.columns * toolbar.rows);
const toolbarOf = (tiles: ReadonlyArray<string>) => Array.take(tiles, grid.columns * toolbar.rows);

const SawTiles = Schema.TaggedStruct("SawTiles", { tiles: Schema.Array(Schema.String) });
const decodeSawTiles = Schema.decodeUnknownOption(SawTiles);

/** What the server recorded: a message from a player, and the Commands it issued. */
const Entry = Schema.Struct({
  _tag: Schema.String,
  at: Schema.optional(Schema.Finite),
  message: Schema.optional(Schema.Struct({
    _tag: Schema.String,
    player: Schema.optional(Schema.String),
    name: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
  })),
  commands: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Struct({ to: Schema.optional(Schema.String) })) }))),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

/** The Updates the server recorded in `directory` since `since`. */
const recordedSince = Effect.fn("recordedSince")(function* (directory: string, since: number) {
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

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** How long the maps must stay the same to count as drawn: the page's frames have no last one. */
const quiet = "3 seconds";

const played = Effect.gen(function* () {
  const path = yield* Path.Path;
  const started = yield* Clock.currentTimeMillis;
  const project = import.meta.dir;
  const bundle = (file: string) => buildBundle(project, path.join(project, "client", file), "@minekube/client/prelude");
  const [viewer, click, scroll, browse, back, forward, address, open, screenshot] = [
    yield* bundle("viewer.ts"),
    yield* bundle("click.ts"),
    yield* bundle("scroll.ts"),
    yield* bundle("browse.ts"),
    yield* bundle("back.ts"),
    yield* bundle("forward.ts"),
    yield* bundle("address.ts"),
    yield* bundle("open.ts"),
    yield* bundle("screenshot.ts"),
  ];
  const api = yield* HttpApiClient.make(Api);

  /** A player on the dev server: the maps its viewer reported last, and what each of its bundles recorded. */
  const join = Effect.fn("join")(function* (name: string) {
    const tiles = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
    const recorded = yield* PubSub.unbounded<{ readonly bundle: string; readonly message: unknown }>();
    yield* api.clients.create({ payload: { name, server: "localhost:25569", bundles: { "wall-viewer": viewer } } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name } }).pipe(Effect.ignore));
    const events = yield* api.clients.events({ params: { name } });
    yield* events.pipe(
      Stream.runForEach((event) => {
        if (event._tag === "State" && (event.state === "exited" || event.state === "failed")) {
          return Effect.die(new Error(`${name}'s client ${event.state}: ${event.message ?? event.exitCode}`));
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
    return { name, tiles, recorded };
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

  /** Which maps differ between two looks. */
  const changed = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) =>
    Array.flatMap(after, (tile, index) => (tile === before[index] ? [] : [index]));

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

  const alex = yield* join("Alex");
  const sam = yield* join("Sam");
  const alexStart = yield* settled(alex);
  const samStart = yield* settled(sam);
  // Each page greets its own viewer: the header's maps differ.
  expect(Array.take(page(alexStart), grid.columns)).not.toEqual(Array.take(page(samStart), grid.columns));
  yield* look(alex, "start");

  // Alex clicks the button: the row of maps with Alex's button changes, nothing of Sam's.
  yield* act(alex, click);
  const alexClicked = yield* changedFrom(alex, alexStart);
  expect(changed(alexStart, alexClicked)).toEqual(button);
  yield* look(alex, "clicked");
  const samAfterClick = yield* settled(sam);
  expect(samAfterClick).toEqual(samStart);

  // Sam scrolls the list: the maps of Sam's list change for Sam, nothing of Alex's.
  yield* act(sam, scroll);
  const samScrolled = yield* changedFrom(sam, samStart);
  expect(changed(samStart, samScrolled)).toEqual(list);
  yield* look(sam, "scrolled");
  const alexAfterScroll = yield* settled(alex);
  expect(alexAfterScroll).toEqual(alexClicked);

  // Alex leaves; Sam's page goes on.
  yield* api.clients.remove({ params: { name: alex.name } });
  yield* act(sam, scroll);
  const samScrolledAgain = yield* changedFrom(sam, samScrolled);
  expect(changed(samScrolled, samScrolledAgain)).toEqual(list);

  // Sam types `/browse home`: the page opens again, scrolled to the top as at the start, and the toolbar's back
  // button now has a page to go back to.
  yield* api.bundles.install({ params: { name: sam.name, bundle: "wall-browse" }, payload: browse });
  const samBrowsed = yield* changedFrom(sam, samScrolledAgain);
  expect(page(samBrowsed)).toEqual(page(samStart));
  expect(toolbarOf(samBrowsed)).not.toEqual(toolbarOf(samStart));
  yield* look(sam, "browsed");

  // Back goes to the page before, whose toolbar can go forward but not back; forward returns to where Sam was.
  yield* act(sam, back);
  const samBack = yield* changedFrom(sam, samBrowsed);
  expect(toolbarOf(samBack)).not.toEqual(toolbarOf(samBrowsed));
  expect(toolbarOf(samBack)).not.toEqual(toolbarOf(samStart));
  yield* look(sam, "back");
  yield* act(sam, forward);
  const samForward = yield* changedFrom(sam, samBack);
  expect(toolbarOf(samForward)).toEqual(toolbarOf(samBrowsed));

  // The address bar asks for an address in Paper's dialog; Sam types one and opens it, and the toolbar shows it.
  yield* act(sam, address);
  yield* run(sam, "wall-open", open);
  const samOpened = yield* changedFrom(sam, samForward);
  expect(toolbarOf(samOpened)).not.toEqual(toolbarOf(samForward));
  yield* look(sam, "opened");

  // The server's recording says what the game made of each press, scroll and address.
  const server = yield* defaultServer;
  const directory = path.join(server, "plugins/Minekube/recordings/browser-wall");
  const recorded = yield* recordedSince(directory, started);
  const idOf = (name: string) =>
    Array.findFirst(recorded, ({ message }) => message?._tag === "Joined" && message.name === name).pipe(
      Option.flatMap(({ message }) => Option.fromNullishOr(message?.player)),
      Option.getOrElse(() => name),
    );
  /** A player's presses, scrolls and addresses, each with the Commands it issued. */
  const did = (name: string) =>
    Array.flatMap(recorded, ({ message, commands }) =>
      message?.player === idOf(name) && ["Pressed", "ChangedSlot", "Browsed"].includes(message._tag)
        ? [`${message._tag}: ${Array.join(Array.map(commands ?? [], ({ name, args }) => `${name}${args?.to === undefined ? "" : ` ${args.to}`}`), ", ")}`]
        : []);
  expect(did(alex.name)).toEqual(["Pressed: browser-wall/Click"]);
  expect(did(sam.name)).toEqual([
    "ChangedSlot: browser-wall/Scroll",
    "ChangedSlot: browser-wall/Scroll",
    "Browsed: browser-wall/Navigate",
    "Pressed: browser-wall/Go back",
    "Pressed: browser-wall/Go forward",
    "Pressed: browser-wall/AskAddress",
    "Browsed: browser-wall/Navigate",
  ]);
  const addresses = Array.flatMap(recorded, ({ message }) => (message?._tag === "Browsed" && message.url !== undefined ? [message.url] : []));
  expect(addresses).toEqual(["home", "https://example.com"]);
});

test("two players drive their own pages on one wall", () =>
  Effect.runPromise(played.pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 600_000);
