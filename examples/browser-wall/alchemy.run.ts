/**
 * The browser wall as one stack: its network, a Paper server, the route of its address to it and the game on it. `alchemy dev` (or `mk dev`) runs it
 * on this machine, with the Kitesurf browser the game's pages need (src/Wall.ts).
 */
import * as Minekube from "@minekube/alchemy";
import { Paper } from "@minekube/paper";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import BrowserWall from "./src/game.ts";

export default Alchemy.Stack(
  "browser-wall",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const network = yield* Minekube.Network("Network", { name: stage === "prod" ? "browser-wall" : `browser-wall-${stage}` });
    // The Paper this Minekube release pins, which the dev server and packages/types/paper have too.
    const main = yield* Minekube.Instance("main", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
    yield* Minekube.Route("Entry", { network: network.name, hostname: "@", to: main });
    const wall = yield* Minekube.Deployment("Wall", { bundles: [yield* BrowserWall], network, on: [main] });
    return { network: network.name, version: wall.version };
  }),
);
