/**
 * The Minekube hub, `play.<domain>`, declared as anyone's network: the network, its server, the server's volume, the
 * route of the bare address to it and the hub's bundle on it. Nothing here is Minekube's own: another network writes the
 * same, with its own name and host. What only an operator gives (Cloud Games' grant that lets an instance run always) is
 * infra's (infra/network.run.ts) on staging and prod.
 *
 * `alchemy dev` (or `mk dev`) runs all of it on this machine, as Alchemy runs a Worker in workerd: the Minekube API
 * and the relay are the providers' local simulators, the server a process, the bundle again on every save. A change
 * here is planned as anywhere: another Minestom release replaces the server gracefully (its world is in the volume),
 * so does another JVM setting, and a new Minekube release (its platform pin and runtime) updates it. `alchemy deploy --stage staging` (or prod) does
 * the same on Cloud Games.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Minekube from "@minekube/alchemy";
import { Minestom } from "@minekube/minestom";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";
import HubBundle from "./src/game.ts";

export default Alchemy.Stack(
  "minekube-hub",
  // The Minekube API: in `alchemy dev` the local one, else MINEKUBE_API (the stage's). Staging and prod keep their
  // state where infra keeps its own, in Minekube's state store Worker (`infra/src/State.ts`, never the account's default
  // store), so any machine deploys them; `alchemy dev` on this one.
  {
    providers: Minekube.providers(),
    state: Layer.unwrap(Effect.map(Alchemy.Stage, (stage) => (stage === "staging" || stage === "prod" ? Cloudflare.state({ workerName: "minekube-alchemy-state-store" }) : Alchemy.localState()))),
  },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Play", { name: "play" });

    // Where the stage is Minekube's (staging, prod), its operator gives the hub its login right (infra/network.run.ts); on a
    // machine's own API, `alchemy dev` is the API's admin and gives it here: this network's servers hand out login codes.
    const stage = yield* Alchemy.Stage;
    if (stage !== "staging" && stage !== "prod") {
      yield* Minekube.Access("LoginServer", { role: "login_server", subjects: [Minekube.serversOf("play")] });
    }

    // One server, always on where its network's grant allows it (Cloud Games' for this network does), at the Minestom this
    // Minekube release pins: in dev a process on this machine with the same settings.
    const server = yield* Minekube.Instance("hub", {
      network,
      spec: Minestom.spec({
        memoryMiB: 1536,
        // The instance key, the server's identity in the network, and the game's recordings: kept when the server is replaced,
        // and when it is deleted (the API keeps a network's volumes), until they are deleted on purpose.
        volumes: { "/data": { name: "data", sizeMiB: 2048 } },
        // The hall's board, wordmark and clock are displays 6 chunks from the arrival (apps/networks/hub/src/Hall.ts); Minestom
        // sends entities within 5 unless told more. Players go on to their networks by transfer (the host's own default).
        properties: { "minestom.entity-view-distance": "8" },
      }),
      wake: "always",
    });

    // Where players of play.<domain> arrive: the bare address leads to the hub.
    yield* Minekube.Route("Entry", { network: network.name, hostname: "@", to: server });

    // The hub's bundle on it. Its binding (`Minekube.LoginServerToken`) signs the hub in to the API as the server it is;
    // whether the API lets it give login codes is the API's to say, by `api#login_server`, when the hub asks.
    const hub = yield* Minekube.Deployment("Hub", { bundles: [yield* HubBundle], network: network.name, on: [server] });
    return { network: network.name, server: server.name, version: hub.version };
  }),
);
