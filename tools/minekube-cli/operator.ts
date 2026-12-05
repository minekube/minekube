import type { Operator } from "@minekube/network/Registry";
import { Duration, Effect, FileSystem, Layer, Path, Redacted, Schedule, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Jwk, Jwt } from "effect/jose";
import { home } from "./installation.ts";

/**
 * `mk` as the local registry's issuer: the registry that `mk` runs trusts tokens of a key only this machine holds
 * (`<home>/operator.json`), for its relay (`relay`) and for `mk` itself (`admin`). Each token lives minutes, so no
 * static token exists, locally as little as deployed, where the stage's issuer takes this place (`infra/`).
 */
export const issuer = "https://mk.localhost";

const Pair = Schema.Struct({ privateKey: Jwk.PrivateJwk, publicKey: Jwk.PublicJwk });

const crypto = Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

/** The key pair, made on first use. */
const pair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* home, "operator.json");
  if (yield* fs.exists(file)) return yield* Schema.decodeEffect(Schema.fromJsonString(Pair))(yield* fs.readFileString(file));
  const made = yield* Jwk.generateKeyPair({ algorithm: "EdDSA", kid: "mk" }).pipe(Effect.provide(crypto));
  const generated = { privateKey: Redacted.value(made.privateKey), publicKey: made.publicKey };
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, `${yield* Schema.encodeEffect(Schema.fromJsonString(Pair))(generated)}\n`, { mode: 0o600 });
  return generated;
}).pipe(Effect.orDie);

/** The local registry's operators, for `MINEKUBE_OPERATORS`: this machine's key, for the registry at `audience`. */
export const operators = (audience: string) =>
  Effect.map(pair, ({ publicKey }): ReadonlyArray<Operator> =>
    (["relay", "admin", "login"] as const).map((role) => ({ role, issuer, audience, subject: role, match: "exact", jwks: { keys: [publicKey] } })));

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, iat: Schema.Finite, exp: Schema.Finite });

/** A token for `role` at the registry at `audience`, good for `lifetime`. */
export const token = (role: Operator["role"], audience: string, lifetime: Duration.Input = "10 minutes") =>
  Effect.gen(function* () {
    const key = yield* Jwk.importPrivate(Redacted.make((yield* pair).privateKey), "EdDSA");
    const now = Math.floor(Date.now() / 1000);
    const exp = now + Math.floor(Duration.toSeconds(Duration.fromInputUnsafe(lifetime)));
    return yield* Jwt.sign(Claims, { iss: issuer, sub: role, aud: audience, iat: now, exp }, key);
  }).pipe(Effect.provide(crypto), Effect.orDie);

/**
 * Keeps a relay token for the registry at `audience` in `file` while the scope is open, renewed well before it
 * expires; the relay reads the file before each request (`--registry-token-file`).
 */
export const relayTokenFile = Effect.fn("relayTokenFile")(function* (file: string, audience: string) {
  const fs = yield* FileSystem.FileSystem;
  const write = Effect.flatMap(token("relay", audience), (jwt) => fs.writeFileString(file, Redacted.value(jwt), { mode: 0o600 }));
  yield* write;
  yield* write.pipe(Effect.repeat(Schedule.spaced("4 minutes")), Effect.ignore, Effect.forkScoped);
});
