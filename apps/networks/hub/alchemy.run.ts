/**
 * The Minekube hub, `play.<domain>`, declared as anyone's network: the network, its server, the server's volume and
 * the hub's bundle on it. Nothing here is Minekube's own: another network writes the same, with its own name and
 * host. What only an operator gives (Cloud Games' grant that never sleeps, the login server role) is infra's
 * (infra/network.run.ts) on staging and prod.
 *
 * `alchemy dev` (or `mk dev`) runs all of it on this machine, as Alchemy runs a Worker in workerd: the Minekube API
 * and the relay are the providers' local simulators, the server a process, the bundle again on every save. A change
 * here is planned as anywhere: another Minestom release replaces the server gracefully (its world is in the volume),
 * so does another JVM setting, and a new runtime release updates it. `alchemy deploy --stage staging` (or prod) does
 * the same on Cloud Games.
 */
import * as Minekube from "@minekube/alchemy";
import { MinekubeHost } from "@minekube/minekube-host";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import HubBundle from "./src/game.ts";

export default Alchemy.Stack(
  "minekube-hub",
  // The Minekube API: in `alchemy dev` the local one, else MINEKUBE_API (the stage's).
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const { dev } = yield* Alchemy.AlchemyContext;
    const network = yield* Minekube.Network("Play", { name: "play" });

    // The login server role is an operator's to give: on this machine that is us, the local API's admin; on staging
    // and prod infra gives it (infra/network.run.ts).
    if (dev) yield* Minekube.LoginRole("Login", { network: network.name });

    // Minekube's Cloud Games host (its contract: @minekube/minekube-host), Minestom as it runs it, and the Minekube
    // runtime from the releases MINEKUBE_RELEASES names.
    const host = MinekubeHost;
    const minestom = yield* Minekube.Host.minestom(host);
    const runtime = yield* Minekube.Runtime("Runtime", { platform: "minestom", version: "latest" });

    // The instance key, the server's identity in the network, and the game's recordings: kept when the server is
    // replaced, and kept when the stack is destroyed, until it is deleted on purpose.
    const data = yield* Minekube.Volume("Data", { network: network.name, sizeMiB: 5120 }).pipe(Alchemy.RemovalPolicy.retain());

    // One server, always on, where players of play.<domain> arrive, as Cloud Games allows (its schema): in dev a
    // process on this machine with the same settings.
    const server = yield* Minekube.Server("Hub", {
      host,
      network: network.name,
      name: "hub",
      platform: minestom,
      runtime,
      volume: data,
      entry: true,
      run: {
        memoryMiB: 1536,
        // The hall's board, wordmark and clock are displays 6 chunks from the arrival (apps/networks/hub/src/Hall.ts); Minestom
        // sends entities within 5 unless told more. Players go on to their networks by transfer.
        jvm: { "minestom.entity-view-distance": 8, "minestom.accept-transfers": true },
        onlineMode: true,
        always: true,
      },
    });

    // The hub's bundle on it. Its binding (`Minekube.LoginServerToken`) signs the hub in to the API as the server it is;
    // whether the API lets it give login codes is the API's to say, by the roles it trusts (above), when the hub asks.
    const hub = yield* Minekube.Deployment("Hub", { bundles: [yield* HubBundle], network: network.name, on: [server] });
    return { network: network.name, server: server.name, version: hub.version, runtime: runtime.build };
  }),
);
