// The wall when its browser goes away and comes back, from a player's view. The game runs on the dev network's
// lobby (`mk server --network`) with its pages in a Kitesurf container of this test's own on 127.0.0.1:8788
// (`test/outage/src/game.ts`), so the dev server's wall and its Kitesurf stay as they are. A real client joins
// through the relay and sees its page. The test kills the container: the player is told the page went away and
// the wall shows that it is lost. A click while the browser is still gone tries again and is told so again. Once
// the container runs again, a click opens the page anew. Needs the image of the dev server's Kitesurf
// (`src/game.ts`) and Docker. Run with `bun run test:e2e`. Local only.
import { BunServices } from "@effect/platform-bun";
import { defaultNetwork, installGame } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { devNetwork } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Path, Schedule, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { daemon, page, players, recordedSince } from "./players.ts";
import { lostText } from "./src/BrowserWall.ts";

const container = "minekube-kitesurf-outage";
const image = "ghcr.io/cloudflare/kitesurf:2026.12.2";
/** Where `test/outage/src/game.ts` looks for its browser. */
const port = 8788;
const id = "browser-wall";
/** What the player is told when their page is gone: the start of `lostText`. */
const wentAway = String.startsWith("The page went away (");

/** Runs `docker` with `args` and fails unless it exits 0. */
const docker = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(ChildProcess.make("docker", args, { stdin: "ignore", stdout: "ignore", stderr: "inherit" }));
    if (exitCode !== 0) return yield* Effect.die(new Error(`docker ${Array.join(args, " ")} exited with ${exitCode}`));
  });

/** Waits until the container's Kitesurf answers. */
const up = HttpClient.get(`http://127.0.0.1:${port}/json/version`).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 240 }),
  Effect.orDie,
  Effect.provide(FetchHttpClient.layer),
);

const outage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = yield* Clock.currentTimeMillis;
  const project = import.meta.dir;

  yield* docker("rm", "--force", container);
  yield* docker("run", "--detach", "--name", container, "--publish", `127.0.0.1:${port}:8787`, image);
  yield* Effect.addFinalizer(() => docker("rm", "--force", container).pipe(Effect.ignore));
  yield* up;

  const network = yield* defaultNetwork;
  const lobby = path.join(network, "lobby");
  const game = yield* Vite.bundle({ root: project, entry: path.join(project, "test/outage/src/game.ts"), prelude: "@minekube/paper/prelude" });
  yield* installGame(lobby, id, game);
  yield* Effect.addFinalizer(() => fs.remove(path.join(lobby, "plugins/Minekube/games", `${id}.js`)).pipe(Effect.ignore));

  const { proxy } = yield* devNetwork;
  const { bundle, join, settled, changedFrom, told, act, look } = yield* players(`localhost:${proxy.port}`);
  const click = yield* bundle("click.ts");

  const kai = yield* join("Kai");
  const start = yield* settled(kai);

  // The browser dies: the player is told, and the wall shows the page is lost.
  yield* docker("kill", container);
  yield* told(kai, wentAway);
  const lost = yield* changedFrom(kai, start);
  expect(page(lost)).not.toEqual(page(start));
  yield* look(kai, "lost");

  // A click opens the page again, but the browser is still gone: the player is told once more.
  yield* act(kai, click);
  const lines = yield* told(kai, wentAway, 2);
  expect(lines).toEqual([lostText("the browser stopped"), lostText("the browser cannot be reached")]);

  // The browser is back: a click opens the page as it was at the start.
  yield* docker("start", container);
  yield* up;
  yield* act(kai, click);
  const back = yield* changedFrom(kai, lost);
  expect(back).toEqual(start);
  yield* look(kai, "back");

  // The lobby's recording: each loss came back to the game as LostPage, and each press on the lost wall reopened it.
  const recorded = yield* recordedSince(path.join(lobby, "plugins/Minekube/recordings", id), started);
  const did = Array.flatMap(recorded, ({ message, commands }) =>
    message !== undefined && ["LostPage", "Pressed"].includes(message._tag)
      ? [`${message._tag}: ${Array.join(Array.map(commands ?? [], ({ name }) => name), ", ")}`]
      : []);
  expect(did).toEqual([
    "LostPage: browser-wall/Tell",
    "Pressed: browser-wall/ShowPage",
    "LostPage: browser-wall/Tell",
    "Pressed: browser-wall/ShowPage",
  ]);
});

test("the wall tells a player their page went away when the browser does, and opens it again once it is back", () =>
  Effect.runPromise(outage.pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 600_000);
