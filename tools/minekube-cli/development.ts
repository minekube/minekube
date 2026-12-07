import { Array, Clock, Config, Effect, Option, String } from "effect";
import { readSessions } from "./account.ts";

/** The UUID an offline-mode server gives a name, so a client, a server and `mk` agree on the player. */
export const offlineUuid = (name: string) => {
  const hash = new Bun.CryptoHasher("md5").update(`OfflinePlayer:${name}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${String.slice(hex, 0, 8)}-${String.slice(hex, 8, 12)}-${String.slice(hex, 12, 16)}-${String.slice(hex, 16, 20)}-${String.slice(hex, 20)}`;
};

/** Whether a server listening on `host` (its `server-ip`) is reachable from this machine only; `""` is every address. */
export const isLoopback = (host: string) => host === "localhost" || host === "::1" || String.startsWith("127.")(host);

/** The environment of a server as production runs it: never a development instance, nobody made an operator. */
export const productionEnvironment = { MINEKUBE_DEV: "0", MINEKUBE_DEV_OPS: "" } as const;

/**
 * The environment that makes a server `mk server` or `mk dev` runs on this machine a development instance, read by the
 * Minekube runtimes: `MINEKUBE_DEV=1`, so every player sees the runtime's notices of bundle swaps and failures, and
 * `MINEKUBE_DEV_OPS`, the account `mk` is logged in as at `api` (`mk login`), which becomes an operator on joining, by
 * the UUID it has on that server: its own in online mode, the one its name gives in offline mode. Without a session
 * nobody becomes one, and in offline mode nobody either unless the server listens on this machine only (`host`):
 * there anyone who reaches it may take the developer's name. `MINEKUBE_DEV=0` in mk's own environment runs the
 * server as production does instead. Always both variables, so none comes through from mk's environment unasked.
 */
export const developmentEnvironment = Effect.fn("developmentEnvironment")(function* (
  api: string,
  server: { readonly onlineMode: boolean; readonly host: string },
) {
  const setting = yield* Config.String("MINEKUBE_DEV").pipe(Config.option);
  if (Option.contains(setting, "0")) return productionEnvironment;
  const session = yield* readSessions.pipe(Effect.map((sessions) => Option.fromNullishOr(sessions[api])), Effect.orElseSucceed(() => Option.none()));
  const now = yield* Clock.currentTimeMillis;
  const trusted = server.onlineMode || isLoopback(server.host);
  const operators = Option.match(Option.filter(session, ({ expiresAt }) => trusted && expiresAt > now), {
    onNone: () => [],
    onSome: ({ account }) => [server.onlineMode ? account.id : offlineUuid(account.name)],
  });
  return { MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: Array.join(operators, ",") };
});
