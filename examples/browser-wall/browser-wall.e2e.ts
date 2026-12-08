// The wall from two players' view: two real Minecraft clients join the running dev server (`mk server`, which
// the test puts the wall on, and the Kitesurf container on 127.0.0.1:8787), each sees their own page on the
// same wall, one clicks the button and the other scrolls the list, and each sees only their own change, down to
// which maps changed. Then one leaves and the other keeps scrolling, opens the page again with `/browse`, goes back
// and forward with the toolbar, and opens an address through the address bar's dialog. The clients run in a
// Minekube daemon started for the test. Both sides are read from their recordings: the client bundles record what
// they saw and did (`client/WallViewer.ts`), which is all the test waits for, and the server's recording says
// what the game made of each press. Run with `bun run test:e2e`. Local only.
import { BunServices } from "@effect/platform-bun";
import { defaultServer, installGame } from "@minekube/cli/dev";
import * as Build from "@minekube/alchemy/Build";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Option, Path } from "effect";
import { changed, daemon, page, players, recordedSince, toolbarOf } from "./players.ts";
import { grid, toolbar } from "./src/BrowserWall.ts";
import { rows } from "./src/page.ts";

/** The maps of the test page's button, below the toolbar, and of its list. */
const button = Array.makeBy(grid.columns, (index) => grid.columns * (toolbar.rows + rows.button) + index);
const list = Array.makeBy(grid.columns * (grid.rows - toolbar.rows - rows.list), (index) => grid.columns * (toolbar.rows + rows.list) + index);

const played = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = yield* Clock.currentTimeMillis;
  const dev = yield* devAddresses;
  // The wall on the dev server, built as a deploy builds it: `mk dev` runs the stack's own servers, not this one.
  const server = yield* defaultServer;
  const wall = yield* Build.bundleOfClass({ main: path.join(import.meta.dir, "src/game.ts"), name: "browser-wall", platform: "paper" });
  yield* installGame(server, "browser-wall", wall);
  yield* Effect.addFinalizer(() => fs.remove(path.join(server, "plugins/Minekube/games/browser-wall.js")).pipe(Effect.ignore));
  const { api, bundle, join, settled, changedFrom, run, act, look } = yield* players(`localhost:${dev.server.port}`);
  const [click, scroll, browse, back, forward, address, open] = [
    yield* bundle("click.ts"),
    yield* bundle("scroll.ts"),
    yield* bundle("browse.ts"),
    yield* bundle("back.ts"),
    yield* bundle("forward.ts"),
    yield* bundle("address.ts"),
    yield* bundle("open.ts"),
  ];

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
