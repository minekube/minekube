import { Session } from "@minekube/network/Registry";
import { RegistryApi, Unauthorized } from "@minekube/network/RegistryApi";
import { Data, Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { home } from "./installation.ts";

// The sessions `mk login` keeps, one per registry, in the Minekube home's `sessions.json`, readable by this user
// only (docs/network.md, "Konten"). Access tokens last an hour; `mk` refreshes them as it needs them.

const Sessions = Schema.Record(Schema.String, Session);
const SessionsJson = Schema.fromJsonString(Sessions);

const sessionsFile = Effect.map(Effect.all([home, Path.Path]), ([home, path]) => path.join(home, "sessions.json"));

export const readSessions = Effect.gen(function* () {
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

/** Keeps `session` for `registry`, or forgets the one there. */
export const save = Effect.fn("save")(function* (registry: string, session: Session | undefined) {
  const { [registry]: _, ...others } = yield* readSessions;
  yield* writeSessions(session === undefined ? others : { ...others, [registry]: session });
});

export class NotLoggedIn extends Data.TaggedError("NotLoggedIn")<{ readonly registry: string; readonly reason?: string }> {
  override get message() {
    return `${this.reason ?? "Not logged in"} at ${this.registry}. Run mk login`;
  }
}

/** The registry's API at `registry`, with `token` if given. */
export const client = (registry: string, token?: string) =>
  HttpApiClient.make(RegistryApi, {
    baseUrl: registry,
    ...(token === undefined ? {} : { transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) }),
  });

/** Whether this machine has a session at `registry`. */
export const loggedIn = (registry: string) => Effect.map(readSessions, (sessions) => sessions[registry] !== undefined);

/** The session for `registry`, refreshed first when its access token runs out within a minute. */
export const session = Effect.fn("session")(function* (registry: string) {
  const current = (yield* readSessions)[registry];
  if (current === undefined) return yield* new NotLoggedIn({ registry });
  if (current.accessExpiresAt - Date.now() > 60_000) return current;
  const next = yield* (yield* client(registry)).session.refresh({ payload: { refresh: current.refresh } }).pipe(
    // A refused refresh ends the session here too: it ended at the registry.
    Effect.catchIf(
      (error) => error instanceof Unauthorized,
      (refusal) => Effect.andThen(save(registry, undefined), Effect.fail(new NotLoggedIn({ registry, reason: refusal.reason }))),
    ),
  );
  yield* save(registry, next);
  return next;
});

/** The registry's API at `registry` as the logged-in account. */
export const accountApi = (registry: string) => Effect.flatMap(session(registry), ({ access }) => client(registry, access));
