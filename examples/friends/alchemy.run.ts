/**
 * Friends as one stack: the network, the Worker with its Durable Object, a lobby server and the lobby bundle on it.
 * Each part is declared in its own module (the Worker, its object and the network it trusts in worker/index.ts, the
 * bundle in src/game.ts) with what it needs as bindings, so nothing passes between them here: the Worker
 * trusts the network's servers, the bundle reaches the Worker with their tokens.
 *
 * `alchemy dev` (or `mk dev`) runs it on this machine: the Worker in workerd, the Minekube API, the relay and the
 * lobby server as processes, the bundle again on every save. `alchemy deploy --stage <stage>` deploys the same on
 * Cloudflare and Minekube; the server lands on a host that grants the network (Cloud Games' free tier unless another).
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";
import Friends from "./src/game.ts";
import FriendsWorker, { Network } from "./worker/index.ts";

export default Alchemy.Stack(
  "friends",
  { providers: Layer.mergeAll(Cloudflare.providers(), Minekube.providers()), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Network;
    const worker = yield* FriendsWorker;
    // The Paper the lobby runs on: the server's platform, and what the bundle is built for.
    const paper = yield* Minekube.Paper("Paper", { version: "26.3" });
    const lobby = yield* Minekube.Server("Lobby", { network: network.name, name: "lobby", platform: paper, memoryMiB: 1024 });
    const deployment = yield* Minekube.Deployment("Lobby", { bundles: [yield* Friends], network: network.name, on: [lobby] });
    return { worker: worker.url, network: network.name, version: deployment.version };
  }),
);
