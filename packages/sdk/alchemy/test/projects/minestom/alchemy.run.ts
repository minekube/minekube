/**
 * The smallest Minestom project, as the Paper one is: what `mk dev` runs on this machine, as `dev.e2e.ts` proves.
 */
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Game from "./src/game.ts";

export default Alchemy.Stack(
  "alchemy-test-minestom",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Network", { name: "test-minestom" });
    const minestom = yield* Minekube.Minestom("Minestom", { version: "2026.12.07a-26.3" });
    const server = yield* Minekube.Server("Game", { network, name: "game", platform: minestom, memoryMiB: 1024 });
    const deployment = yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [server] });
    return { network: network.name, version: deployment.version };
  }),
);
