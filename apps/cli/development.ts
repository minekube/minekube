import type { Development } from "@minekube/network/Instances";
import { Array, Clock, Config, Effect, Option, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { readSessions } from "@minekube/alchemy/Account";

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

/**
 * What gives a server a profiler endpoint and a recording from its start (`profiler-control.ts`), empty: only the dev
 * server `mk server` and `mk dev` start gets them, and none comes through from mk's own environment to any other.
 */
export const noProfiler = { MINEKUBE_CONTROL_PORT: "", MINEKUBE_CONTROL_TOKEN_FILE: "", MINEKUBE_PROFILE: "" } as const;

/** The environment of a server as production runs it: never a development instance, nobody made an operator. */
export const productionEnvironment = { MINEKUBE_DEV: "0", MINEKUBE_DEV_OPS: "", ...noProfiler } as const;

/**
 * The environment that makes a server `mk server` or `mk dev` runs on this machine a development instance, read by the
 * Minekube runtimes: `MINEKUBE_DEV=1`, so every player sees the runtime's notices of bundle swaps and failures, and
 * `MINEKUBE_DEV_OPS`, the account `mk` is logged in as at `api` (`mk login`), which becomes an operator on joining, by
 * the UUID it has on that server: its own in online mode, the one its name gives in offline mode. Without a session
 * nobody becomes one, and in offline mode nobody either unless the server listens on this machine only (`host`):
 * there anyone who reaches it may take the developer's name. `MINEKUBE_DEV=0` in mk's own environment runs the
 * server as production does instead. Always every variable, so none comes through from mk's environment unasked.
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
  return { MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: Array.join(operators, ","), ...noProfiler };
});

/**
 * What a server answers pings with for `project` on `branch`: `<project> · <branch>`, or the project alone, as
 * `server.properties` keeps it on one line: without control characters (a line break) or backslashes (an escape, or
 * a line that goes on), at most 128 UTF-16 units, cut between characters (never inside an emoji's pair of units).
 */
export const motdOf = ({ project, branch }: { readonly project: string; readonly branch: Option.Option<string> }) => {
  const clean = (text: string) => String.trim(String.replace(/[\p{Cc}\\]+/gu, "")(text));
  const shown = Option.match(Option.filter(Option.map(branch, clean), String.isNonEmpty), {
    onNone: () => clean(project),
    onSome: (name) => `${clean(project)} · ${name}`,
  });
  let cut = "";
  // By character (a code point), so an emoji's pair of units is never split.
  for (const character of shown) {
    if (cut.length + character.length > 128) break;
    cut += character;
  }
  return cut;
};

/** The branch checked out in `root`, none on a detached HEAD or outside git. */
const branchOf = (root: string) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.string(ChildProcess.make("git", ["-C", root, "symbolic-ref", "--short", "-q", "HEAD"], { stdin: "ignore", stderr: "ignore" }))).pipe(
    Effect.map(String.trim),
    Effect.scoped,
    Effect.option,
    Effect.map(Option.filter(String.isNonEmpty)),
  );

/** `motdOf` the project in `root`, by its folder's name, and the branch checked out there. */
export const projectMotd = Effect.fn("projectMotd")(function* (options: { readonly project: string; readonly root: string }) {
  const branch = yield* branchOf(options.root);
  return motdOf({ project: options.project, branch });
});

/**
 * What `mk dev` asks of the instances it runs in the local dev network (`development` in their spec), which its own
 * host grants as far as it can keep it safe: the account mk is logged in as at `api` as operator, while its session
 * lasts; a console; and the login server of the local API with `loginServer` (`dev.loginServer`). Its MOTD is its
 * host's (`projectMotd`). None with `MINEKUBE_DEV=0` in mk's own environment: the instances run as production does.
 */
export const developmentOf = Effect.fn("developmentOf")(function* (options: {
  readonly api: string;
  readonly loginServer: boolean;
}) {
  const setting = yield* Config.String("MINEKUBE_DEV").pipe(Config.option);
  if (Option.contains(setting, "0")) return Option.none<Development>();
  const session = yield* readSessions.pipe(Effect.map((sessions) => Option.fromNullishOr(sessions[options.api])), Effect.orElseSucceed(() => Option.none()));
  const now = yield* Clock.currentTimeMillis;
  const operators = Option.match(Option.filter(session, ({ expiresAt }) => expiresAt > now), { onNone: () => [], onSome: ({ account }) => [account] });
  return Option.some<Development>({
    ...(operators.length === 0 ? {} : { operators }),
    console: true,
    ...(options.loginServer ? { loginServer: true } : {}),
  });
});
