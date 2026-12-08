/**
 * A host's own key: made on the host, kept in a file only its user reads, shown to the API once with an enrollment
 * code and proof of holding it, and then signing each request's token. The API here is the test's own (Bun.serve) and
 * checks what the real one does: the proof against the public key it was shown, and its binding to the code.
 */
import { BunServices } from "@effect/platform-bun";
import * as Hosts from "@minekube/network/Hosts";
import { describe, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";
import { HostError } from "../src/Host.ts";
import * as HostKeys from "../src/HostKeys.ts";

const crypto = Layer.mergeAll(Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)), Digest.layerWebCrypto);
const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof crypto> | FileSystem.FileSystem | Path.Path | Layer.Success<typeof FetchHttpClient.layer>>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
  Effect.runPromise(effect.pipe(Effect.provide([crypto, BunServices.layer, FetchHttpClient.layer])));

const Proof = Schema.Struct({ iss: Schema.String, sub: Schema.String, aud: Schema.String, iat: Schema.Finite, exp: Schema.Finite, purpose: Schema.String, bind: Schema.String });
const decodeBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Hosts.EnrollRequest));

/** Checks a JWT against one public key as the API does: signature, audience, and what it is about. */
const verified = (token: string, key: Hosts.HostKey, host: string, origin: string) =>
  Jwt.verifyWithKeySet(Proof, token, { issuer: host, audience: origin, algorithms: ["EdDSA"], requiredClaims: ["exp", "iat", "sub", "aud"] }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the one key the test's API knows.
    Effect.provide(Layer.unwrap(Effect.map(Schema.decodeEffect(Jwks.KeySet)({ keys: [{ ...key, kid: host, alg: "EdDSA", use: "sig" }] }), Jwks.layerLocal)).pipe(Layer.provideMerge(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))))),
  );

describe("the key file", () => {
  test("keeps the key with mode 600 in a directory of 700, replaces it whole, and reads none before one is kept", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectory();
      const file = path.join(dir, "state", "host.json");
      const store = yield* HostKeys.fileStore(file);
      const none = yield* store.load;
      expect(Option.isNone(none)).toBe(true);
      const first = yield* Hosts.generateKey;
      yield* store.save(first.secret);
      const second = yield* Hosts.generateKey;
      yield* store.save(second.secret);
      const loaded = yield* store.load;
      expect(Option.isSome(loaded) && Hosts.publicOf(Redacted.value(loaded.value))).toEqual(second.publicKey);
      const info = yield* fs.stat(file);
      expect(info.mode & 0o777).toBe(0o600);
      const folder = path.dirname(file);
      const dirInfo = yield* fs.stat(folder);
      expect(dirInfo.mode & 0o777).toBe(0o700);
      const leftover = yield* fs.exists(`${file}.new`);
      expect(leftover).toBe(false);
      // A file nobody can read as a key is an error that says what to do, never a new key made quietly.
      yield* fs.writeFileString(file, "{not a key");
      const broken = yield* Effect.flip(store.load);
      expect(broken.reason).toContain("enroll the host again");
      yield* fs.remove(dir, { recursive: true });
    })));
});

describe("enrolling", () => {
  /** An API that takes one code, checks the proof, and answers the host's record. */
  const api = (answers: { status: number }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const seen: Array<{ readonly path: string; readonly text: string }> = [];
        const server = Bun.serve({
          port: 0,
          fetch: (request) =>
            request.text().then((text) => {
              seen.push({ path: new URL(request.url).pathname, text });
              if (answers.status !== 200) return new Response("The enrollment code is unknown", { status: answers.status });
              return Response.json({ host: "cloud", createdAt: 1 });
            }),
        });
        return { server, seen, url: `http://localhost:${server.port}` };
      }),
      ({ server }) => Effect.promise(() => server.stop(true)),
    );

  test("shows the code with the public key and a proof only the key's holder makes, and keeps the key once the API took it", () =>
    run(Effect.scoped(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const store = yield* HostKeys.fileStore(path.join(dir, "host.json"));
      const server = yield* api({ status: 200 });
      const record = yield* HostKeys.enroll({ host: "cloud", api: server.url, code: "mkh_secretcode", store });
      expect(record.host).toBe("cloud");
      const [heard] = server.seen;
      expect(heard?.path).toBe("/v1/hosts/cloud/enroll");
      if (heard === undefined) throw new Error("the API heard nothing");
      const call = { body: yield* decodeBody(heard.text) };
      expect(call.body.code).toBe("mkh_secretcode");
      expect(call.body.publicKey.kty).toBe("OKP");
      const digests = yield* Digest.Digest;
      const digest = yield* digests.digestHex(Digest.sha256, new TextEncoder().encode("mkh_secretcode"));
      const checked = yield* verified(call.body.proof, call.body.publicKey, "cloud", server.url);
      const proof = checked.claims;
      expect([proof.purpose, proof.bind, proof.sub]).toEqual(["enroll", digest, "cloud"]);
      // What was kept is the key the API was shown.
      const kept = yield* store.load;
      expect(Option.isSome(kept) && Hosts.publicOf(Redacted.value(kept.value))).toEqual(call.body.publicKey);
    }))));

  test("keeps no key for a code the API refuses, and leaves the key it had", () =>
    run(Effect.scoped(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const store = yield* HostKeys.fileStore(path.join(dir, "host.json"));
      const earlier = yield* Hosts.generateKey;
      yield* store.save(earlier.secret);
      const server = yield* api({ status: 401 });
      const failure = yield* Effect.flip(HostKeys.enroll({ host: "cloud", api: server.url, code: "mkh_wrong", store }));
      expect(failure).toBeInstanceOf(HostError);
      expect(failure.reason).toContain("401");
      const kept = yield* store.load;
      expect(Option.isSome(kept) && Hosts.publicOf(Redacted.value(kept.value))).toEqual(earlier.publicKey);
    }))));
});

describe("credentials", () => {
  test("sign a fresh token each time, for the API's origin, and fail with what to do while the host has no key", () =>
    run(Effect.scoped(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const store = yield* HostKeys.fileStore(path.join(dir, "host.json"));
      const missing = yield* Effect.flip(HostKeys.credentials({ host: "cloud", api: "http://localhost:4776/", store }));
      expect(missing.reason).toContain("mk hosts enroll cloud");
      const { secret, publicKey } = yield* Hosts.generateKey;
      yield* store.save(secret);
      const credentials = yield* HostKeys.credentials({ host: "cloud", api: "http://localhost:4776/", store });
      expect(credentials.publicKey).toEqual(publicKey);
      const token = yield* credentials.token;
      // Its audience is the API's origin, not its URL.
      const claims = yield* Jwt.decodeUnverified(Redacted.value(token));
      expect([claims.claims.iss, claims.claims.sub, claims.claims.aud]).toEqual(["cloud", "cloud", "http://localhost:4776"]);
      expect(claims.protectedHeader.kid).toBe("cloud");
      const lifetime = Number(claims.claims.exp) - Number(claims.claims.iat);
      expect(lifetime).toBe(Hosts.signedFor);
      expect(lifetime).toBeLessThanOrEqual(Hosts.tokenLifetime);
    }))));
});
