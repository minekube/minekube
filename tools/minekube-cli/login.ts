import { Session } from "@minekube/network/Registry";
import { RegistryApi } from "@minekube/network/RegistryApi";
import { Console, Data, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Command, Flag, Prompt } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { home } from "./installation.ts";
import { refused, registryFlag } from "./registry.ts";

// Accounts (docs/network.md, "Konten"): `mk login` redeems a one-time code a Minekube login server gave the
// player, and keeps the session per registry in the Minekube home, readable by this user only. Access tokens last
// an hour; `mk` refreshes them as it needs them.

const Sessions = Schema.Record(Schema.String, Session);
const SessionsJson = Schema.fromJsonString(Sessions);

const sessionsFile = Effect.map(Effect.all([home, Path.Path]), ([home, path]) => path.join(home, "sessions.json"));

const readSessions = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* sessionsFile;
  if (!(yield* fs.exists(file))) return {};
  return yield* Effect.flatMap(fs.readFileString(file), Schema.decodeEffect(SessionsJson));
});

const writeSessions = Effect.fn("writeSessions")(function* (sessions: typeof Sessions.Type) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* sessionsFile;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, `${yield* Schema.encodeEffect(SessionsJson)(sessions)}\n`, { mode: 0o600 });
  // `mode` only applies to a new file.
  yield* fs.chmod(file, 0o600);
});

const save = Effect.fn("save")(function* (registry: string, session: Session | undefined) {
  const { [registry]: _, ...others } = yield* readSessions;
  yield* writeSessions(session === undefined ? others : { ...others, [registry]: session });
});

class NotLoggedIn extends Data.TaggedError("NotLoggedIn")<{ readonly registry: string }> {
  override get message() {
    return `Not logged in at ${this.registry}. Run mk login`;
  }
}

/** Where players get a login code for `registry`: its hub, `play.<domain>` for `registry.<domain>`. */
const hubOf = (registry: string) => {
  const host = new URL(registry).hostname;
  return host.startsWith("registry.") ? `play.${host.slice("registry.".length)}` : undefined;
};

/** The registry's API at `registry`, with `token` if given. */
const client = (registry: string, token?: string) =>
  HttpApiClient.make(RegistryApi, {
    baseUrl: registry,
    ...(token === undefined ? {} : { transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) }),
  });

/** The session for `registry`, refreshed first when its access token runs out within a minute. */
export const session = Effect.fn("session")(function* (registry: string) {
  const current = (yield* readSessions)[registry];
  if (current === undefined) return yield* new NotLoggedIn({ registry });
  if (current.accessExpiresAt - Date.now() > 60_000) return current;
  const next = yield* refused((yield* client(registry)).session.refresh({ payload: { refresh: current.refresh } })).pipe(
    // A refused refresh ends the session here too: it ended at the registry.
    Effect.tapError(() => save(registry, undefined)),
  );
  yield* save(registry, next);
  return next;
});

/** The registry's API at `registry` as the logged-in account. */
export const accountApi = (registry: string) => Effect.flatMap(session(registry), ({ access }) => client(registry, access));

export const loginCommand = Command.make("login", {
  code: Flag.String("code").pipe(Flag.optional, Flag.withDescription("The login code the hub gave you. Without it, mk asks for it.")),
  device: Flag.String("device").pipe(Flag.withDefault("mk"), Flag.withDescription("A name for this session, e.g. the machine.")),
  registry: registryFlag,
}, ({ code, device, registry }) =>
  Effect.gen(function* () {
    const given = Option.isSome(code) ? code.value : yield* Effect.gen(function* () {
      const hub = hubOf(registry);
      yield* Console.log(
        hub === undefined
          ? "Join the registry's login server in Minecraft and click [Log in] in the chat for a code."
          : `Join ${hub} in Minecraft: Java Edition and click [Log in] in the chat for a code.`,
      );
      return yield* Prompt.String({ message: "Login code" });
    });
    const started = yield* refused((yield* client(registry)).session.start({ payload: { code: given, device } }));
    yield* save(registry, started);
    yield* Console.log(`Logged in as ${started.account.name} at ${registry}, until ${new Date(started.expiresAt).toISOString().slice(0, 10)} at the latest`);
  })
).pipe(Command.withDescription("Log in with your Minecraft account: join the Minekube hub, click [Log in] in the chat, and give mk the code it shows (or --code)."));

export const logoutCommand = Command.make("logout", { registry: registryFlag }, ({ registry }) =>
  Effect.gen(function* () {
    if ((yield* readSessions)[registry] === undefined) return yield* Console.log(`Not logged in at ${registry}`);
    // Ends the session at the registry; it is forgotten here even if the registry has ended it already.
    yield* Effect.flatMap(accountApi(registry), (api) => api.account.logout()).pipe(Effect.ignore);
    yield* save(registry, undefined);
    yield* Console.log(`Logged out at ${registry}`);
  })
).pipe(Command.withDescription("End this machine's session at the registry."));

export const whoamiCommand = Command.make("whoami", { registry: registryFlag }, ({ registry }) =>
  Effect.gen(function* () {
    const me = yield* refused(Effect.flatMap(accountApi(registry), (api) => api.account.me()));
    yield* Console.log(`${me.name} (${me.id}) at ${registry}`);
  })
).pipe(Command.withDescription("Show the Minecraft account mk is logged in as."));
