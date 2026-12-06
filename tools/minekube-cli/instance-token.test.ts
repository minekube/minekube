/**
 * Instance tokens end to end: a connector in a network of a local API (workerd, on a port of its own) signs a
 * token, and a service that knows only the API verifies it the way any Worker would, with `jose` against the
 * network's key set at `/n/<network>/jwks` and the issuer its discovery document names.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, Stream, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { checkout } from "./installation.ts";
import { instanceId, localApi, managerClient } from "./minekube-api.ts";

const network = "tokens";
const audience = "https://friends.example";

/** A port nothing listens on now, for the test's own api. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

const Discovery = Schema.Struct({ issuer: Schema.String, jwks_uri: Schema.String });
const KeySet = Schema.Struct({ keys: Schema.Array(Schema.Struct({ kid: Schema.String })) });

class Unverified extends Schema.TaggedError<Unverified, { readonly brand: unique symbol }>()("Unverified", { reason: Schema.String }) {}

/** What `jose` makes of `token` for `options`, or why it refuses it. */
const verify = (token: string, jwksUri: string, options: { readonly issuer: string; readonly audience: string }) =>
  Effect.tryPromise({
    try: () => jwtVerify(token, createRemoteJWKSet(new URL(jwksUri)), { ...options, algorithms: ["EdDSA"] }),
    catch: (error) => Unverified.make({ reason: error instanceof Error ? error.message : globalThis.String(error) }),
  });

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

describe("instance tokens", () => {
  test("a connector's token verifies against its network's key set, with jose", () =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const port = yield* freePort;
      // mk is the local API's admin, with a key of its own in this home.
      const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
      const api = yield* asMk(localApi(path.join(home, "api.log"), port));

      // A connector that joins with an invite giving it a label, as `mk network invite --labels game=parkour` makes one.
      const plugin = path.join(home, "plugin");
      const id = yield* instanceId(path.join(plugin, "instance.key"));
      const invite = yield* asMk(Effect.flatMap(managerClient(api), (client) => client.admin.invite({ payload: { network, lifetime: 3600, labels: { game: "parkour" } } })));
      yield* fs.writeFileString(path.join(plugin, "invite"), invite.token);
      const config = path.join(plugin, "connector.json");
      const json = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        relays: [],
        labels: { stage: "lobby", game: "mine" },
        directory: { api },
        join: { network, token: "invite" },
      });
      yield* fs.writeFileString(config, json);

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* checkout("The connector");
      const connector = yield* spawner.spawn(ChildProcess.make("cargo", ["run", "--quiet", "-p", "connector", "--example", "token", "--", config, audience], { cwd: root, stdin: "ignore", stderr: "inherit" }));
      const printed = yield* Stream.decodeText(connector.stdout).pipe(
        Stream.splitLines,
        Stream.filter((line) => String.startsWith(line, "token ")),
        Stream.runHead,
        Effect.timeout("3 minutes"),
      );
      const token = String.slice(Option.getOrElse(printed, () => ""), "token ".length);
      expect(token).not.toBe("");

      // The verifier's side: discovery, then the key set, until the instance said hello and is listed.
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const discovery = yield* client.get(`${api}/n/${network}/.well-known/openid-configuration`).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Discovery)));
      expect(discovery.issuer).toBe(`${api}/n/${network}`);
      expect(discovery.jwks_uri).toBe(`${api}/n/${network}/jwks`);
      yield* client.get(discovery.jwks_uri).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(KeySet)),
        Effect.filterOrFail((set) => Array.some(set.keys, (key) => key.kid === id), () => Unverified.make({ reason: "the instance is not in the key set yet" })),
        Effect.retry(Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
      );

      const { payload, protectedHeader } = yield* verify(token, discovery.jwks_uri, { issuer: discovery.issuer, audience });
      expect(protectedHeader).toEqual({ alg: "EdDSA", typ: "JWT", kid: id });
      expect(payload.iss).toBe(`${api}/n/${network}`);
      expect(payload.sub).toBe(id);
      expect(payload.aud).toBe(audience);
      // Its own labels, the invite's over them, and its platform: the labels `mk instances` shows, but for the region.
      expect(payload.labels).toEqual({ stage: "lobby", game: "parkour", "minekube.com/platform": "paper", "minekube.com/version": "test" });
      expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
      expect(decodeProtectedHeader(token).kid).toBe(id);

      // Made for someone else, or taken for another network's: refused. Another network's key set lacks the key.
      const otherAudience = yield* Effect.flip(verify(token, discovery.jwks_uri, { issuer: discovery.issuer, audience: "https://elsewhere.example" }));
      expect(otherAudience.reason).toContain("aud");
      const otherIssuer = yield* Effect.flip(verify(token, discovery.jwks_uri, { issuer: `${api}/n/elsewhere`, audience }));
      expect(otherIssuer.reason).toContain("iss");
      const otherNetwork = yield* Effect.flip(verify(token, `${api}/n/elsewhere/jwks`, { issuer: `${api}/n/elsewhere`, audience }));
      expect(otherNetwork.reason).toContain("no applicable key");
    }).pipe(
      Effect.scoped,
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
      Effect.provide([services, BunServices.layer]),
    )), 240_000);
});
