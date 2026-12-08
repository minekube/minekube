/**
 * A host's identity is its own Ed25519 key (`@minekube/network/Hosts`): the private half never leaves the host, the API
 * keeps the public half, and every request and socket shows a token the key signed a moment ago. A host gets its key
 * once, by enrolling with a code its owner asked the API for (`mk hosts enroll`): `enroll` makes the key, shows the code
 * and proof that the host holds the key, and keeps the key in a `KeyStore`: a file for a process (`fileStore`, mode 600),
 * a Kubernetes Secret for a cluster's host. `credentials` then gives the `token` that `HostConnection` signs
 * each request with.
 */
import * as Hosts from "@minekube/network/Hosts";
import { Effect, FileSystem, Option, Path, Redacted, Schema, String } from "effect";
import { Digest, Signature } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HostError } from "./Host.ts";

/** Where a host keeps its private key: one key, read when the host starts and replaced when it enrolls or rotates. */
export interface KeyStore {
  /** The key, or none while the host has not enrolled. */
  readonly load: Effect.Effect<Option.Option<Redacted.Redacted<Hosts.HostSecret>>, HostError>;
  /** Keeps `secret` in place of any earlier key, readable by the host alone. */
  readonly save: (secret: Redacted.Redacted<Hosts.HostSecret>) => Effect.Effect<void, HostError>;
}

const encodeSecret = Schema.encodeEffect(Schema.fromJsonString(Hosts.HostSecret));
const decodeSecret = Schema.decodeUnknownEffect(Schema.fromJsonString(Hosts.HostSecret));

/** The text a store keeps of a key, and the key it reads back. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a codec pair for stores to share, not an operation on a subject.
export const secretText = {
  encode: (secret: Redacted.Redacted<Hosts.HostSecret>) =>
    encodeSecret(Redacted.value(secret)).pipe(Effect.mapError(() => HostError.make({ reason: "The host's key cannot be written" }))),
  decode: (text: string) =>
    decodeSecret(text).pipe(
      Effect.mapBoth({
        onSuccess: (secret) => Redacted.make(secret),
        onFailure: () => HostError.make({ reason: "The host's key is unreadable: enroll the host again with a new code" }),
      }),
    ),
};

/**
 * A key in `file`, written with mode 600 in a directory only its user reads (700), and replaced whole: the new key goes
 * to a file beside it first, and takes the place of the old one in one step, so a stop never leaves half a key.
 */
export const fileStore = (file: string): Effect.Effect<KeyStore, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const failed = (what: string) => (error: { readonly message: string }) => HostError.make({ reason: `The host's key file ${file}: ${what}: ${error.message}` });
    return {
      load: Effect.gen(function* () {
        if (!(yield* fs.exists(file))) return Option.none();
        const text = yield* fs.readFileString(file);
        const secret = yield* secretText.decode(text);
        return Option.some(secret);
      }).pipe(Effect.mapError((error) => (error._tag === "HostError" ? error : failed("not readable")(error)))),
      save: (secret) =>
        Effect.gen(function* () {
          const text = yield* secretText.encode(secret);
          const dir = path.dirname(file);
          yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
          const next = `${file}.new`;
          yield* fs.writeFileString(next, text, { mode: 0o600 });
          // The mode of an existing file is not changed by writing it.
          yield* fs.chmod(next, 0o600);
          yield* fs.rename(next, file);
        }).pipe(Effect.mapError((error) => (error._tag === "HostError" ? error : failed("not written")(error)))),
    } satisfies KeyStore;
  });

/** The API's origin, which every token of the host names as its audience. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a conversion of one value.
export const originOf = (api: string) => new URL(api).origin;

/** What a host signs with: its id, the API it signs for, and its key. */
export interface Credentials {
  /** The token for one request or socket, signed now (`Hosts.token`): what `HostConnection` takes as its `token`. */
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError>;
  /** The public half of the key, as the API keeps it. */
  readonly publicKey: Hosts.HostKey;
}

/**
 * The host's credentials from the key in `store`; fails while it has none (it enrolls first, `enroll`). Signing needs
 * the `Signature` service of the Effect runtime, which the credentials keep.
 */
export const credentials = (options: { readonly host: string; readonly api: string; readonly store: KeyStore }): Effect.Effect<Credentials, HostError, Signature.Signature> =>
  Effect.gen(function* () {
    const kept = yield* options.store.load;
    if (Option.isNone(kept)) {
      return yield* HostError.make({ reason: `${options.host} has no key yet: enroll it with the code its owner asked for (mk hosts enroll ${options.host})` });
    }
    const signing = yield* Effect.context<Signature.Signature>();
    const secret = kept.value;
    const signed = { host: options.host, origin: originOf(options.api), secret };
    return {
      publicKey: Hosts.publicOf(Redacted.value(secret)),
      token: Hosts.token(signed).pipe(
        Effect.provideContext(signing),
        Effect.mapError((error) => HostError.make({ reason: `The host cannot sign its token: ${error.message}` })),
      ),
    };
  });

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Hosts.HostRecord));
const encodeEnroll = Schema.encodeEffect(Schema.fromJsonString(Hosts.EnrollRequest));
const encodeRotate = Schema.encodeEffect(Schema.fromJsonString(Hosts.RotateRequest));

/** The API's answer to a request of a host: its status, and what it said. */
const answer = (api: string, request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.execute(request).pipe(Effect.timeout("30 seconds"));
    return { status: response.status, body: yield* response.text };
  }).pipe(Effect.mapError((error) => HostError.make({ reason: `${api}: ${error.message}` })));

/**
 * Enrolls host `host` at the API `api` with the `code` its owner asked for: makes a key, shows the code with the
 * public half and proof that the host holds the private one, and, once the API took it, keeps the key in `store` in place
 * of any earlier one. The host's owner asks for a code with `mk hosts enroll` (or `POST /v1/hosts/:host/enrollments`);
 * it works once, for 15 minutes, and a new one takes the old one's place. A failure to keep the key after the API took
 * it leaves the host without a key it can use: ask for a new code.
 */
export const enroll = (options: { readonly host: string; readonly api: string; readonly code: string; readonly store: KeyStore }) =>
  Effect.gen(function* () {
    const { publicKey, secret } = yield* Hosts.generateKey.pipe(Effect.mapError((error) => HostError.make({ reason: `The host cannot make a key: ${error.message}` })));
    const digests = yield* Digest.Digest;
    const bind = yield* digests.digestHex(Digest.sha256, new TextEncoder().encode(options.code));
    const origin = originOf(options.api);
    const proof = yield* Hosts.proof({ host: options.host, origin, secret, purpose: "enroll", bind }).pipe(
      Effect.mapError((error) => HostError.make({ reason: `The host cannot sign its proof: ${error.message}` })),
    );
    const body = yield* encodeEnroll({ code: options.code, publicKey, proof: Redacted.value(proof) }).pipe(Effect.orDie);
    const request = HttpClientRequest.post(`${String.replace(/\/+$/u, "")(options.api)}/v1/hosts/${options.host}/enroll`).pipe(HttpClientRequest.bodyText(body, "application/json"));
    const { status, body: text } = yield* answer(options.api, request);
    if (status !== 200) return yield* HostError.make({ reason: `The API did not enroll ${options.host} (${status}): ${text}` });
    const record = yield* decodeRecord(text).pipe(Effect.mapError(() => HostError.make({ reason: "The API's answer to the enrollment is unreadable" })));
    yield* options.store.save(secret);
    return record;
  });

/** The host as the API has it, read with the host's own token: whether its key is enrolled, and who owns it. */
export const self = (options: { readonly api: string; readonly token: Credentials["token"] }) =>
  Effect.gen(function* () {
    const token = yield* options.token;
    const request = HttpClientRequest.get(`${String.replace(/\/+$/u, "")(options.api)}/v1/hosts/self`).pipe(HttpClientRequest.bearerToken(token));
    const { status, body } = yield* answer(options.api, request);
    if (status === 401 || status === 403) return Option.none<Hosts.HostRecord>();
    if (status !== 200) return yield* HostError.make({ reason: `The API did not answer for this host (${status}): ${body}` });
    const record = yield* decodeRecord(body).pipe(Effect.mapError(() => HostError.make({ reason: "The API's answer for this host is unreadable" })));
    return Option.some(record);
  });

/**
 * Replaces the host's key by a new one, signed with the old: the old one stops working at once. The new key is kept in
 * `store` once the API took it; a failure to keep it leaves the host without a key it can use, which its owner repairs
 * with a new code.
 */
export const rotate = (options: { readonly host: string; readonly api: string; readonly current: Credentials; readonly store: KeyStore }) =>
  Effect.gen(function* () {
    const { publicKey, secret } = yield* Hosts.generateKey.pipe(Effect.mapError((error) => HostError.make({ reason: `The host cannot make a key: ${error.message}` })));
    const origin = originOf(options.api);
    const proof = yield* Hosts.proof({ host: options.host, origin, secret, purpose: "rotate", bind: publicKey.x }).pipe(
      Effect.mapError((error) => HostError.make({ reason: `The host cannot sign its proof: ${error.message}` })),
    );
    const token = yield* options.current.token;
    const payload = yield* encodeRotate({ publicKey, proof: Redacted.value(proof) }).pipe(Effect.orDie);
    const request = HttpClientRequest.put(`${String.replace(/\/+$/u, "")(options.api)}/v1/hosts/self/key`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyText(payload, "application/json"),
    );
    const { status, body } = yield* answer(options.api, request);
    if (status !== 200) return yield* HostError.make({ reason: `The API did not rotate the key of ${options.host} (${status}): ${body}` });
    yield* options.store.save(secret);
    return publicKey;
  });

/**
 * The host's credentials at `api`, enrolling when they are needed: the key in `store` if the API takes it as the host's
 * (`self`), else a new one, enrolled with the code `code` gives. A key the API does not take is one it revoked, one of
 * an API that was made again, or none. `code` is asked only then, and `none` says the host has no code to enroll with,
 * which fails with what its owner does (`mk hosts enroll`); `consumed` runs once the API took the code, to remove what
 * held it. A transient failure of the API is an error, never a reason to enroll again.
 */
export const ensure = <R, R2 = never>(options: {
  readonly host: string;
  readonly api: string;
  readonly store: KeyStore;
  readonly code: Effect.Effect<Option.Option<string>, HostError, R>;
  readonly consumed?: Effect.Effect<void, HostError, R2>;
}) =>
  Effect.gen(function* () {
    const known = { host: options.host, api: options.api, store: options.store };
    const kept = yield* Effect.option(credentials(known));
    if (Option.isSome(kept)) {
      const record = yield* self({ api: options.api, token: kept.value.token });
      if (Option.isSome(record)) return kept.value;
    }
    const code = yield* options.code;
    if (Option.isNone(code)) {
      return yield* HostError.make({ reason: `${options.host} has no key the API takes: its owner asks for a code with mk hosts enroll ${options.host} (it works once, for 15 minutes), and the host enrolls with it` });
    }
    yield* enroll({ ...known, code: code.value });
    if (options.consumed !== undefined) yield* options.consumed;
    return yield* credentials(known);
  });
