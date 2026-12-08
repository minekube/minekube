/**
 * The browser wall as one stack: its network, a Paper server and the game on it. `alchemy dev` (or `mk dev`) runs it
 * on this machine, with the Kitesurf browser the game's pages need (src/Wall.ts).
 */
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import BrowserWall from "./src/game.ts";

export default Alchemy.Stack(
  "browser-wall",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const network = yield* Minekube.Network("Network", { name: stage === "prod" ? "browser-wall" : `browser-wall-${stage}` });
    // The Paper the wall is built for: the one the dev server and packages/types/paper have.
    const paper = yield* Minekube.Paper("Paper", { version: "26.3" });
    const main = yield* Minekube.Server("Main", { network, name: "main", platform: paper, memoryMiB: 1024, entry: true });
    const wall = yield* Minekube.Deployment("Wall", { bundles: [yield* BrowserWall], network, on: [main] });
    return { network: network.name, version: wall.version };
  }),
);
