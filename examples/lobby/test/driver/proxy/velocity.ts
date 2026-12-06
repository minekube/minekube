import { Velocity, VelocityServer } from "@minekube/velocity";
import { Array, Effect } from "effect";

// The keyboard of a vanilla client in the version matrix (`matrix.e2e.ts`). A client as Mojang ships it
// cannot be told to type, so this bundle runs each command as the player, through Velocity's command
// manager, whenever the player arrives on a server: `/server arena`, then `/lobby`, then `/server arena`
// again for the test's kick. What depends on the client's version, the server switches and the chat the
// proxy sends, still happens in the real client. Logs every arrival with the protocol the client speaks.
// Used by the matrix test, never by players.
const steps = ["server arena", "lobby", "server arena"];

export default Velocity.make(Effect.gen(function* () {
  const { host, proxy } = yield* VelocityServer;
  const arrivals = new Map<com.velocitypowered.api.proxy.Player, number>();
  const scope = yield* Effect.scope;

  yield* Velocity.on("com.velocitypowered.api.event.connection.DisconnectEvent", (event) =>
    Effect.sync(() => {
      arrivals.delete(event.getPlayer());
    }));

  yield* Velocity.on("com.velocitypowered.api.event.player.ServerPostConnectEvent", (event) =>
    Effect.suspend(() => {
      const player = event.getPlayer();
      const current = player.getCurrentServer();
      const server = current.isPresent() ? current.get().getServerInfo().getName() : "nowhere";
      const arrival = (arrivals.get(player) ?? 0) + 1;
      arrivals.set(player, arrival);
      const protocol = player.getProtocolVersion();
      const versions = Array.join(Java.from<string>(protocol.getVersionsSupportedBy().toArray()), ", ");
      host.log(`${player.getUsername()} arrived on ${server} (${arrival}) speaking protocol ${protocol.getProtocol()} (${versions})`);
      const command = steps[arrival - 1];
      if (command === undefined) return Effect.void;
      // A moment later, as a player types once the world has loaded.
      return Effect.sync(() => proxy.getCommandManager().executeAsync(player, command)).pipe(
        Effect.delay("2 seconds"),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    }));
}));
