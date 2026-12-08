/**
 * The smallest Paper project (a bundle `game`, a server and a deployment `Game`: ids that differ only by case meet on a
 * case-insensitive file system, and no state file may be shared): a network, a Paper instance on the network's granted host and the game on it. What
 * `mk dev` (= `alchemy dev`) runs on this machine, as `packages/sdk/alchemy/test/dev.e2e.ts` proves.
 */
import * as Minekube from "@minekube/alchemy";
import { Paper } from "@minekube/paper";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Game from "./src/game.ts";

export default Alchemy.Stack(
  "alchemy-test-paper",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Network", { name: "test-paper" });
    const server = yield* Minekube.Instance("game", { network, spec: Paper.spec({ memoryMiB: 1024 }) });
    const deployment = yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [server] });
    return { network: network.name, version: deployment.version };
  }),
);
