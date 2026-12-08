import type { Operator } from "@minekube/network/Registry";
import { Array, Clock, Duration, Effect, FileSystem, Path, Random, Redacted, Schedule, Schema } from "effect";
import { Jwk, Jwt } from "effect/jose";
import { minekubeHome as home } from "./DevSlot.ts";

/**
 * `mk` as the local API's issuer: the API that `mk` runs trusts tokens of a key only this machine holds
 * (`<home>/operator.json`), for its relay (`relay`) and for `mk` itself (`admin`). A host is no operator: it has a key
 * of its own (`Hosts.ts`), which the local API's admin enrolls for the local host. A login server is no operator: its
 * network has the role `login_server` (`Access.ts`). Each token lives minutes, so no static token exists, locally as
 * little as deployed, where the stage's issuer takes this place (`infra/`).
 */
export const issuer = "https://mk.localhost";

/** The id of the local API's host (`defaultHost`): an ownerless host, which the local API's admin manages. */
export const hostId = "host";

/**
 * The local API's operator setting for its host (`MINEKUBE_DEFAULT_HOST`, as a deployed API has one for Minekube's):
 * every network of this machine, whoever names it, gets the process host with room for a few servers, with its
 * first instance, so `alchemy dev` and `alchemy deploy` of a stack at the local API run on this machine's host.
 */
export const defaultHost = `{"host":"${hostId}","grant":{"maxRunning":4,"maxMemoryMiB":8192,"maxVolumeMiB":20480,"wake":["onRoute","manual","always"]},"perAccount":100,"unowned":true}`;

const Pair = Schema.Struct({ privateKey: Jwk.PrivateJwk, publicKey: Jwk.PublicJwk });

/** The key pair, made on first use. */
const pair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* home;
  const file = path.join(directory, "operator.json");
  if (yield* fs.exists(file)) {
    const json = yield* fs.readFileString(file);
    return yield* Schema.decodeEffect(Schema.fromJsonString(Pair))(json);
  }
  const made = yield* Jwk.generateKeyPair({ algorithm: "EdDSA", kid: "mk" });
  const generated = { privateKey: Redacted.value(made.privateKey), publicKey: made.publicKey };
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const json = yield* Schema.encodeEffect(Schema.fromJsonString(Pair))(generated);
  yield* fs.writeFileString(file, `${json}\n`, { mode: 0o600 });
  return generated;
}).pipe(Effect.orDie);

/** The local API's operators, for `MINEKUBE_OPERATORS`: this machine's key, for the API at `audience`. */
export const operators = (audience: string) =>
  Effect.map(pair, ({ publicKey }): ReadonlyArray<Operator> =>
    Array.map(["relay", "admin"] as const, (role) => ({ role, issuer, audience, subject: role, match: "exact", jwks: { keys: [publicKey] } })));

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, iat: Schema.Finite, exp: Schema.Finite });

/** A token for `role` at the API at `audience`, good for `lifetime`. */
export const token = Effect.fn("token")(function* (role: Operator["role"], audience: string, lifetime: Duration.Input = "10 minutes") {
  const { privateKey } = yield* pair;
  const key = yield* Jwk.importPrivate(Redacted.make(privateKey), "EdDSA");
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const exp = now + Math.floor(Duration.toSeconds(Duration.fromInputUnsafe(lifetime)));
  return yield* Jwt.sign(Claims, { iss: issuer, sub: role, aud: audience, iat: now, exp }, key);
}, Effect.orDie);

/**
 * Writes `text` to `file` whole or not at all, readable by this user only (mode 600): into a file of its own first,
 * then renamed over it, so a reader never sees half a token.
 */
export const writeSecret = Effect.fn("writeSecret")(function* (file: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  const suffix = yield* Random.nextIntBetween(0, 2 ** 40);
  const temporary = `${file}.${suffix.toString(36)}.tmp`;
  yield* fs.writeFileString(temporary, text, { mode: 0o600 });
  yield* fs.rename(temporary, file).pipe(Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true }))));
});

/**
 * Keeps a token for `role` at the API at `audience` in `file` (mode 600) while the scope is open, renewed well before
 * it expires: the relay reads it before each request (`--api-token-file`). It never goes into an environment variable
 * or a log.
 */
export const tokenFile = Effect.fn("tokenFile")(function* (role: "relay", file: string, audience: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const write = Effect.flatMap(token(role, audience), (jwt) => writeSecret(file, Redacted.value(jwt)));
  yield* write;
  // Gone with the scope, so no expired token stays behind; a renewal that fails is tried again at the next round.
  yield* Effect.addFinalizer(() => fs.remove(file, { force: true }).pipe(Effect.ignore));
  yield* write.pipe(
    Effect.catchCause((cause) => Effect.logWarning(`Renewing ${file} failed; trying again in 4 minutes`, cause)),
    Effect.repeat(Schedule.spaced("4 minutes")),
    Effect.forkScoped,
  );
});
