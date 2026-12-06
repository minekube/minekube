import { fromJava, Paper, PaperServer, toJava } from "@minekube/paper";
import { Effect, Layer } from "effect";
import type { RpcClientError } from "effect/rpc";
import { View } from "effect/ui";
import { Backend, layer } from "./Backend.ts";
import type { NotHere, PlayerId, UnknownPlayer } from "./FriendsApi.ts";
import { AddFriend, Announce, Leave, ListFriends, Lobby, LobbyMessage, Tell } from "./Lobby.ts";

// The lobby's server half: Paper events and `/friend` become Lobby messages, and the Lobby's Commands call the
// friends Worker over Effect RPC. Paper's player ids are the API's (`PlayerId`), so they pass as they are.
const Component = Java.type("net.kyori.adventure.text.Component");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Player = Java.type("org.bukkit.entity.Player");


const playerId = (player: org.bukkit.entity.Player) => fromJava("java.util.UUID", player.getUniqueId());

const LobbyGame = Paper.component(Lobby).make({
  subscriptions: () => [
    Paper.event("org.bukkit.event.player.PlayerJoinEvent", (event) =>
      LobbyMessage.Joined({ player: playerId(event.getPlayer()), name: event.getPlayer().getName() })),
    Paper.event("org.bukkit.event.player.PlayerQuitEvent", (event) => LobbyMessage.Left({ player: playerId(event.getPlayer()) })),
    Paper.command("friend", (sender, args) => {
      if (!(sender instanceof Player)) return undefined;
      const [action, name] = args;
      if (action === "add" && name !== undefined) return LobbyMessage.AddRequested({ player: playerId(sender), name });
      return LobbyMessage.ListRequested({ player: playerId(sender) });
    }, {
      description: "Adds a friend, or lists yours",
      usage: "/friend [add <name> | list]",
      suggest: (_, args) => (args.length === 1 ? ["add", "list"] : []),
    }),
  ],
  view: () => View.text(""),
});

/** What the backend could not do, as the player reads it. */
/** Why a request failed, in words for the player. */
const reasonOf = (error: RpcClientError.RpcClientError | UnknownPlayer | NotHere) => {
  switch (error._tag) {
    case "UnknownPlayer":
      return `nobody named ${error.asked} played here yet`;
    // The backend missed this server's word that the player joined, as after its connection dropped: joining again tells it.
    case "NotHere":
      return "the backend does not know you are here yet, join again";
    default:
      return "the backend is unreachable, try again";
  }
};

const failed = (player: PlayerId) => (error: RpcClientError.RpcClientError | UnknownPlayer | NotHere) =>
  Effect.succeed(LobbyMessage.Failed({ player, reason: reasonOf(error) }));

const Commands = Layer.mergeAll(
  Announce.toLayer(Effect.gen(function* () {
    const backend = yield* Backend;
    return ({ player, name }) =>
      backend.Joined({ player, name }).pipe(Effect.map((friends) => LobbyMessage.Greeted({ player, friends })), Effect.catch(failed(player)));
  })),
  Leave.toLayer(Effect.gen(function* () {
    const backend = yield* Backend;
    return ({ player }) => Effect.ignore(backend.Left({ player }));
  })),
  AddFriend.toLayer(Effect.gen(function* () {
    const backend = yield* Backend;
    return ({ player, name }) =>
      backend.Add({ player, name }).pipe(Effect.map((friend) => LobbyMessage.Added({ player, friend })), Effect.catch(failed(player)));
  })),
  ListFriends.toLayer(Effect.gen(function* () {
    const backend = yield* Backend;
    return ({ player }) =>
      backend.List({ player }).pipe(Effect.map((friends) => LobbyMessage.Listed({ player, friends })), Effect.catch(failed(player)));
  })),
  Tell.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player, lines }) =>
      Effect.sync(() => {
        const online = server.getPlayer(toJava("java.util.UUID", player));
        for (const line of lines) online?.sendMessage(Component.text(line, NamedTextColor.AQUA));
      });
  })),
).pipe(
  // The Worker's URL, from the mode's .env file (`envPrefix` in vite.config.ts); the audience its tokens name.
  Layer.provide(layer(import.meta.env.FRIENDS_BACKEND ?? "")),
);

export default Paper.make(Paper.mount(LobbyGame, {}).pipe(Effect.provide(Commands)));
