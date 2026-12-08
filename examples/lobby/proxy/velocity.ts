import * as Minekube from "@minekube/alchemy";
import { fromJava, toJava, Velocity, VelocityServer } from "@minekube/velocity";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Effect, Layer } from "effect";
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

const LobbyProxy = Velocity.component(Lobby).make({
  subscriptions: ($) => [
    Velocity.command("lobby", (context) => {
      const source = context.getSource();
      if (!(source instanceof Player)) return undefined;
      const current = source.getCurrentServer();
      return LobbyMessage.AskedForLobby({ player: uuid(source), from: current.isPresent() ? current.get().getServerInfo().getName() : null });
    }, { aliases: ["hub"] }),
    Velocity.event("com.velocitypowered.api.event.player.KickedFromServerEvent", (event) => {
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
});

const Commands = Layer.mergeAll(
  Tell.toLayer(Effect.gen(function* () {
    const { proxy } = yield* VelocityServer;
    return ({ player, text }) =>
      Effect.sync(() => {
        const target = proxy.getPlayer(toJava("java.util.UUID", player));
        if (target.isPresent()) target.get().sendMessage(Component.text(text, COLOR));
      });
  })),
  Connect.toLayer(Effect.gen(function* () {
    const { proxy } = yield* VelocityServer;
    return ({ player, server }) =>
      Effect.gen(function* () {
        const target = proxy.getPlayer(toJava("java.util.UUID", player));
        const registered = proxy.getServer(server);
        if (!target.isPresent() || !registered.isPresent()) return LobbyMessage.Connected({ player, server, ok: false });
        const result = yield* Velocity.future(target.get().createConnectionRequest(registered.get()).connect());
        return LobbyMessage.Connected({ player, server, ok: result.isSuccessful() });
      }).pipe(Effect.orElseSucceed(() => LobbyMessage.Connected({ player, server, ok: false })));
  })),
);

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  yield* host.run(Velocity.mount(LobbyProxy, {}).pipe(Effect.provide(Commands)));
});

/** The lobby proxy code, on any Velocity proxy: alchemy.run.ts places it. */
export default class LobbyBundle extends Minekube.Velocity.Bundle<LobbyBundle>()("lobby", { main: import.meta.url }, program) {}
