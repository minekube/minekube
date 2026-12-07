import { fromJava, Jvm, Paper, PaperServer, toJava } from "@minekube/paper";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Clock, Effect, Layer, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { View } from "effect/ui";
import { Hub, HubMessage, IssueLoginCode, Prepare, ShowLoginCode, Tell, Welcome } from "./Hub.ts";
import { System } from "./jdk.ts";

// The hub's server half: Paper events become Hub messages, and the Hub's Commands call Paper and the Minekube API. The
// hub is a Minekube network like any other, this bundle on a stock Paper server with the runtime (infra/src/Hub.ts).
const ClickEvent = Java.type("net.kyori.adventure.text.event.ClickEvent");
const Component = Java.type("net.kyori.adventure.text.Component");
const Difficulty = Java.type("org.bukkit.Difficulty");
const Files = Java.type("java.nio.file.Files");
const GameMode = Java.type("org.bukkit.GameMode");
const GameRules = Java.type("org.bukkit.GameRules");
const HoverEvent = Java.type("net.kyori.adventure.text.event.HoverEvent");
const JavaPath = Java.type("java.nio.file.Path");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const Title = Java.type("net.kyori.adventure.title.Title");

const repository = "https://github.com/minekube/minekube";

/**
 * Where this hub asks for login codes: the Minekube API, and the file with its service account's token, which the
 * API trusts as a login server (`infra/src/Hub.ts`). A hub without them, as on a dev server, gives no codes.
 */
const loginServer = () => {
  const api = System.getenv("MINEKUBE_API");
  const token = System.getenv("MINEKUBE_LOGIN_TOKEN");
  return api === null || token === null ? undefined : { api, token };
};

const HubGame = Paper.component(Hub).make({
  subscriptions: () => [
    Paper.event("org.bukkit.event.player.PlayerJoinEvent", (event) => {
      const player = event.getPlayer();
      return HubMessage.Joined({
        player: fromJava("java.util.UUID", player.getUniqueId()),
        name: player.getName(),
        returning: player.hasPlayedBefore(),
      });
    }),
    Paper.event("org.bukkit.event.player.PlayerCommandPreprocessEvent", (event) => {
      if (String.toLowerCase(String.trim(event.getMessage())) !== "/login") return undefined;
      const player = event.getPlayer();
      return HubMessage.LoginRequested({ player: fromJava("java.util.UUID", player.getUniqueId()), name: player.getName() });
    }, { cancel: true }),
  ],
  view: () => View.text(""),
});

const copyable = (text: string, color: typeof NamedTextColor.GREEN) =>
  Component.text(text, color)
    .clickEvent(ClickEvent.copyToClipboard(text))
    .hoverEvent(HoverEvent.showText(Component.text("Click to copy", NamedTextColor.GRAY)));

const Commands = Layer.mergeAll(
  Prepare.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return () =>
      Effect.sync(() => {
        const world = server.getWorlds().get(0);
        world.setGameRule(GameRules.ADVANCE_TIME, false);
        world.setGameRule(GameRules.ADVANCE_WEATHER, false);
        world.setGameRule(GameRules.SPAWN_MOBS, false);
        world.setGameRule(GameRules.FALL_DAMAGE, false);
        world.setGameRule(GameRules.PVP, false);
        world.setDifficulty(Difficulty.PEACEFUL);
        world.setStorm(false);
        world.setTime(6000);
      });
  })),
  Welcome.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player: id, name, returning }) =>
      Effect.sync(() => {
        const player = server.getPlayer(toJava("java.util.UUID", id));
        if (player === null) return;
        player.setGameMode(GameMode.ADVENTURE);
        player.teleport(player.getWorld().getSpawnLocation().add(0.5, 0, 0.5));
        player.showTitle(Title.title(Component.text("Minekube", NamedTextColor.AQUA), Component.text("hub", NamedTextColor.GRAY)));
        player.sendMessage(Component.text(returning ? `Welcome back, ${name}.` : `Welcome to Minekube, ${name}.`, NamedTextColor.AQUA));
        player.sendMessage(Component.text(
          "This hub is a Minekube network: a stock Paper server running an Effect bundle, reached through a relay.",
          NamedTextColor.GRAY,
        ));
        player.sendMessage(
          Component.text("Build your own: ", NamedTextColor.GRAY)
            .append(Component.text(repository, NamedTextColor.AQUA).clickEvent(ClickEvent.openUrl(repository))),
        );
        if (loginServer() !== undefined) {
          player.sendMessage(
            Component.text("Your Minecraft account is your Minekube account: ", NamedTextColor.GRAY).append(
              Component.text("[Log in]", NamedTextColor.GREEN)
                .clickEvent(ClickEvent.runCommand("/login"))
                .hoverEvent(HoverEvent.showText(Component.text("A one-time code for mk login", NamedTextColor.GRAY))),
            ),
          );
        }
      });
  })),
  IssueLoginCode.toLayer(Effect.succeed(({ player, name }) => {
    const login = loginServer();
    if (login === undefined) return Effect.succeed(HubMessage.LoginFailed({ player, reason: "this server gives no login codes" }));
    return Effect.gen(function* () {
      const file = yield* Jvm.attempt(Files, (files) => files.readString(JavaPath.of(login.token)));
      const token = String.trim(file);
      const api = yield* HttpApiClient.make(MinekubeApi, {
        baseUrl: login.api,
        transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      });
      const issued = yield* api.login.login({ payload: { id: player, name } });
      return HubMessage.LoginIssued({ player, code: issued.code, expiresAt: issued.expiresAt });
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning(`No login code for ${name}`, error), HubMessage.LoginFailed({ player, reason: "the Minekube API did not answer; try again" }))),
      Effect.provide(FetchHttpClient.layer),
    );
  })),
  ShowLoginCode.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player: id, code, expiresAt }) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sync(() => {
        const player = server.getPlayer(toJava("java.util.UUID", id));
        if (player === null) return;
        const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
        player.sendMessage(
          Component.text(`Your login code, once, for ${minutes} min: `, NamedTextColor.GRAY).append(copyable(code, NamedTextColor.GREEN)),
        );
        // The command names this hub's API unless it is mk's default: MINEKUBE_LOGIN_API says how (empty for the
        // default, a short name such as staging), else the URL.
        const api = System.getenv("MINEKUBE_LOGIN_API") ?? loginServer()?.api ?? "";
        const command = api === "" ? `mk login --code ${code}` : `mk login --api ${api} --code ${code}`;
        player.sendMessage(
          Component.text("Run it, or give it to your coding agent: ", NamedTextColor.GRAY).append(copyable(command, NamedTextColor.AQUA)),
        );
      }));
  })),
  Tell.toLayer(Effect.gen(function* () {
    const { server } = yield* PaperServer;
    return ({ player, text }) => Effect.sync(() => server.getPlayer(toJava("java.util.UUID", player))?.sendMessage(Component.text(text, NamedTextColor.RED)));
  })),
);

export default Paper.make(Paper.mount(HubGame, {}).pipe(Effect.provide(Commands)));
