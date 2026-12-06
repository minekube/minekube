import { Session } from "@minekube/network/Registry";
import { RegistryApi, Unauthorized } from "@minekube/network/RegistryApi";
import { Data, Effect, FileSystem, Option, Path, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { home } from "./installation.ts";

// The sessions `mk login` keeps, one per registry, in the Minekube home's `sessions.json`, readable by this user
// only (docs/network.md, "Konten"). Access tokens last an hour; `mk` refreshes them as it needs them.

const Sessions = Schema.Record(Schema.String, Session);
const SessionsJson = Schema.fromJsonString(Sessions);

const sessionsFile = Effect.map(Effect.all([home, Path.Path]), ([home, path]) => path.join(home, "sessions.json"));
const lockDirectory = Effect.map(Effect.all([home, Path.Path]), ([home, path]) => path.join(home, "sessions.lock"));

/** A lock older than this belongs to an `mk` that ended while holding it. */
const staleLock = 30_000;

class SessionsBusy extends Data.TaggedError("SessionsBusy")<{ readonly lock: string }> {
  override get message() {
    return `Another mk keeps the sessions busy; if none runs, remove ${this.lock}`;
  }
}

/**
 * Runs `effect` while no other `mk` on this machine reads or changes the sessions. A refresh token works once, and
 * the registry ends a session whose token comes twice: two `mk` refreshing at once would log the user out.
 */
const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lock = yield* lockDirectory;
    yield* fs.makeDirectory(path.dirname(lock), { recursive: true });
    // Making a directory either succeeds or finds it there, in one step: the lock.
    const take = Effect.gen(function* () {
      if (yield* fs.makeDirectory(lock).pipe(Effect.as(true), Effect.orElseSucceed(() => false))) return;
      const since = Option.flatMap(yield* Effect.option(fs.stat(lock)), (info) => info.mtime);
      if (Option.isSome(since) && Date.now() - since.value.getTime() > staleLock) yield* Effect.ignore(fs.remove(lock, { recursive: true }));
      return yield* new SessionsBusy({ lock });
    });
    return yield* Effect.acquireUseRelease(
      take.pipe(Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "40 seconds" })))),
      () => effect,
      () => Effect.ignore(fs.remove(lock, { recursive: true })),
    );
  });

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

const store = Effect.fn("store")(function* (registry: string, session: Session | undefined) {
  const { [registry]: _, ...others } = yield* readSessions;
  yield* writeSessions(session === undefined ? others : { ...others, [registry]: session });
});

/** Keeps `session` for `registry`, or forgets the one there. */
export const save = (registry: string, session: Session | undefined) => exclusive(store(registry, session));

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

/** Whether `session` still works for a minute without a refresh. */
const fresh = (session: Session) => session.accessExpiresAt - Date.now() > 60_000;

/**
 * The session for `registry`, refreshed first when its access token runs out within a minute: by one `mk` at a
 * time, and the others take the refreshed session it saved.
 */
export const session = Effect.fn("session")(function* (registry: string) {
  const current = (yield* readSessions)[registry];
  if (current === undefined) return yield* new NotLoggedIn({ registry });
  if (fresh(current)) return current;
  return yield* exclusive(
    Effect.gen(function* () {
      const latest = (yield* readSessions)[registry];
      if (latest === undefined) return yield* new NotLoggedIn({ registry });
      if (fresh(latest)) return latest;
      const next = yield* (yield* client(registry)).session.refresh({ payload: { refresh: latest.refresh } }).pipe(
        // A refused refresh ends the session here too: it ended at the registry.
        Effect.catchIf(
          (error) => error instanceof Unauthorized,
          (refusal) => Effect.andThen(store(registry, undefined), Effect.fail(new NotLoggedIn({ registry, reason: refusal.reason }))),
        ),
      );
      yield* store(registry, next);
      return next;
    }),
  );
});

/** The registry's API at `registry` as the logged-in account. */
export const accountApi = (registry: string) => Effect.flatMap(session(registry), ({ access }) => client(registry, access));
