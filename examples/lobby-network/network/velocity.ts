import { fromJava, Network, toJava, Velocity } from "@minekube/network";
import { Effect, Layer } from "effect";
import { View } from "effect/ui";
import { Connect, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

// The proxy half: Velocity's events and commands become Lobby messages, and the Lobby's Commands call
// Velocity. Classes are typed from the Velocity API jar. No wrapper and no adapter code in between.
const Component = Java.type("net.kyori.adventure.text.Component");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const PlainText = Java.type("net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer");
const Player = Java.type("com.velocitypowered.api.proxy.Player");
const RedirectPlayer = Java.type("com.velocitypowered.api.event.player.KickedFromServerEvent$RedirectPlayer");

// Change it and save: the running proxy swaps in the new revision while players stay connected.
const COLOR = NamedTextColor.GOLD;

const uuid = (player: com.velocitypowered.api.proxy.Player) => fromJava("java.util.UUID", player.getUniqueId());

const LobbyNetwork = Network.component(Lobby).make({
  subscriptions: ($) => [
    Network.command("lobby", (context) => {
      const source = context.getSource();
      if (!(source instanceof Player)) return undefined;
      const current = source.getCurrentServer();
      return LobbyMessage.AskedForLobby({ player: uuid(source), from: current.isPresent() ? current.get().getServerInfo().getName() : null });
    }, { aliases: ["hub"] }),
    Network.event("com.velocitypowered.api.event.player.KickedFromServerEvent", (event) => {
      const from = event.getServer().getServerInfo().getName();
      // A kick while joining leaves the player where they were, and one from the lobby itself is Velocity's to handle.
      if (event.kickedDuringServerConnect() || from === $.model.lobby) return undefined;
      const reason = event.getServerKickReason();
      return LobbyMessage.Kicked({
        player: uuid(event.getPlayer()),
        from,
        reason: reason.isPresent() ? PlainText.plainText().serialize(reason.get()) : "no reason given",
      });
    }, {
      result: (event, { proxy }) => {
        const lobby = proxy.getServer($.model.lobby);
        // An empty message, because `Kicked` tells the player itself; Velocity would add its own otherwise.
        return lobby.isPresent() ? RedirectPlayer.create(lobby.get(), Component.empty()) : event.getResult();
      },
    }),
  ],
  view: () => View.text(""),
});

const Commands = Layer.mergeAll(
  Tell.toLayer(Effect.gen(function* () {
    const { proxy } = yield* Velocity;
    return ({ player, text }) =>
      Effect.sync(() => {
        const target = proxy.getPlayer(toJava("java.util.UUID", player));
        if (target.isPresent()) target.get().sendMessage(Component.text(text, COLOR));
      });
  })),
  Connect.toLayer(Effect.gen(function* () {
    const velocity = yield* Velocity;
    const { proxy } = velocity;
    return ({ player, server }) =>
      Effect.gen(function* () {
        const target = proxy.getPlayer(toJava("java.util.UUID", player));
        const registered = proxy.getServer(server);
        if (!target.isPresent() || !registered.isPresent()) return LobbyMessage.Connected({ player, server, ok: false });
        const result = yield* Network.future(target.get().createConnectionRequest(registered.get()).connect());
        return LobbyMessage.Connected({ player, server, ok: result.isSuccessful() });
      }).pipe(
        Effect.catch(() => Effect.succeed(LobbyMessage.Connected({ player, server, ok: false }))),
        Effect.provideService(Velocity, velocity),
      );
  })),
);

export default Network.make(Network.mount(LobbyNetwork, {}).pipe(Effect.provide(Commands)));
