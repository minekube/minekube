// The wall from two players' view: two real Minecraft clients join the running dev server (`mk server`, with
// `mk dev examples/browser-wall` and the Kitesurf container on 127.0.0.1:8787), each sees their own page on the
// same wall, one clicks the button and the other scrolls the list, and each sees only their own change, down to
// which maps changed. Then one leaves and the other keeps scrolling, and opens the page again with `/browse`. The
// clients run in a Minekube daemon started for the test; each reports the maps its client received
// (`client/viewer.ts`), and actions are bundles installed while it plays (`client/click.ts`, `client/scroll.ts`,
// `client/browse.ts`). Run with `bun run test:e2e`. Local only.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle } from "@minekube/cli/dev";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, Layer, Path, Ref, Schema, Stream } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { grid } from "./src/BrowserWall.ts";
import { rows } from "./src/page.ts";

/** The maps of the test page's button, and of its list. */
const button = Array.makeBy(grid.columns, (index) => grid.columns * rows.button + index);
const list = Array.makeBy(grid.columns * (grid.rows - rows.list), (index) => grid.columns * rows.list + index);

const SawTiles = Schema.TaggedStruct("SawTiles", { tiles: Schema.Array(Schema.String) });
const decodeSawTiles = Schema.decodeUnknownOption(SawTiles);

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

interface Seen {
  readonly tiles: ReadonlyArray<string>;
  readonly at: number;
}

const played = Effect.gen(function* () {
  const path = yield* Path.Path;
  const project = import.meta.dir;
  const bundle = (file: string) => buildBundle(project, path.join(project, "client", file), "@minekube/client/prelude");
  const [viewer, click, scroll, browse, screenshot] = [
    yield* bundle("viewer.ts"),
    yield* bundle("click.ts"),
    yield* bundle("scroll.ts"),
    yield* bundle("browse.ts"),
    yield* bundle("screenshot.ts"),
  ];
  const api = yield* HttpApiClient.make(Api);

  /** A player on the dev server whose viewer reports the wall's maps, the latest kept in the Ref. */
  const join = Effect.fn("join")(function* (name: string) {
    const seen = yield* Ref.make<Seen>({ tiles: [], at: 0 });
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
        if (saw._tag === "None") return Effect.void;
        return Clock.currentTimeMillis.pipe(Effect.flatMap((at) => Ref.set(seen, { tiles: saw.value.tiles, at })));
      }),
      Effect.forkScoped,
    );
    return { name, seen };
  });
  type Player = Effect.Success<ReturnType<typeof join>>;

  /** The maps once they stopped changing for three seconds: the page drawn, not the colours shown while it opens. */
  const settled = (player: Player) =>
    Effect.gen(function* () {
      for (;;) {
        const { tiles, at } = yield* Ref.get(player.seen);
        const now = yield* Clock.currentTimeMillis;
        if (tiles.length > 0 && !tiles.includes("none") && now - at > 3000) return tiles;
        yield* Effect.sleep("250 millis");
      }
    }).pipe(Effect.timeoutOrElse({ duration: "3 minutes", orElse: () => Effect.die(new Error(`${player.name} saw no settled wall`)) }));

  /** Which maps differ between two looks. */
  const changed = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) =>
    Array.flatMap(after, (tile, index) => (tile === before[index] ? [] : [index]));

  /** Installs an action bundle into a player's client, its id new each time so it runs again. */
  let actions = 0;
  const act = (player: Player, action: string) =>
    api.bundles.install({ params: { name: player.name, bundle: `wall-action-${++actions}` }, payload: action });
  /** What the player sees, in `.dev/clients/<name>/screenshots/browser-wall-<step>.png`, to look at by eye. */
  const look = (player: Player, step: string) =>
    api.bundles.install({ params: { name: player.name, bundle: `browser-wall-${step}` }, payload: screenshot });

  const alex = yield* join("Alex");
  const sam = yield* join("Sam");
  const alexStart = yield* settled(alex);
  const samStart = yield* settled(sam);
  // Each page greets its own viewer: the header's maps differ.
  expect(Array.take(alexStart, grid.columns)).not.toEqual(Array.take(samStart, grid.columns));
  yield* look(alex, "start");

  // Alex clicks the button: the row of maps with Alex's button changes, nothing of Sam's.
  yield* act(alex, click);
  yield* Effect.sleep("1 second");
  const alexClicked = yield* settled(alex);
  expect(changed(alexStart, alexClicked)).toEqual(button);
  yield* look(alex, "clicked");
  const samAfterClick = yield* settled(sam);
  expect(samAfterClick).toEqual(samStart);

  // Sam scrolls the list: the maps of Sam's list change for Sam, nothing of Alex's.
  yield* act(sam, scroll);
  yield* Effect.sleep("1 second");
  const samScrolled = yield* settled(sam);
  expect(changed(samStart, samScrolled)).toEqual(list);
  yield* look(sam, "scrolled");
  const alexAfterScroll = yield* settled(alex);
  expect(alexAfterScroll).toEqual(alexClicked);

  // Alex leaves; Sam's page goes on.
  yield* api.clients.remove({ params: { name: alex.name } });
  yield* act(sam, scroll);
  yield* Effect.sleep("1 second");
  const samScrolledAgain = yield* settled(sam);
  expect(changed(samScrolled, samScrolledAgain)).toEqual(list);

  // Sam types `/browse home`: the page opens again, scrolled to the top as at the start.
  yield* act(sam, browse);
  yield* Effect.sleep("1 second");
  const samBrowsed = yield* settled(sam);
  expect(samBrowsed).toEqual(samStart);
});

test("two players drive their own pages on one wall", () =>
  Effect.runPromise(played.pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 600_000);
