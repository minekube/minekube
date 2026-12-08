/**
 * The lobby as one stack: its network, the Velocity it is built for and the proxy code on the network's proxy. Its
 * servers are the dev network's (`mk server --network`: `lobby` and `arena` behind Velocity).
 */
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Lobby from "./proxy/velocity.ts";

export default Alchemy.Stack(
  "lobby",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const network = yield* Minekube.Network("Network", { name: stage === "prod" ? "lobby" : `lobby-${stage}` });
    // The Velocity the proxy code is built for: packages/types/velocity has its API.
    yield* Minekube.Velocity("Velocity", { version: "4.3.1" });
    const lobby = yield* Minekube.Deployment("Lobby", { bundles: [yield* Lobby], network, on: "*" });
    return { network: network.name, version: lobby.version };
  }),
);
