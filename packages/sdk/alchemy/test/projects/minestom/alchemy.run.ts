/**
 * The smallest Minestom project, as the Paper one is: what `mk dev` runs on this machine, as `dev.e2e.ts` proves.
 */
import * as Minekube from "@minekube/alchemy";
import { Minestom } from "@minekube/minestom";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Game from "./src/game.ts";

export default Alchemy.Stack(
  "alchemy-test-minestom",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Network", { name: "test-minestom" });
    const server = yield* Minekube.Instance("game", { network, spec: Minestom.spec({ memoryMiB: 1024 }) });
    const deployment = yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [server] });
    return { network: network.name, version: deployment.version };
  }),
);
