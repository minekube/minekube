/**
 * Who is a member of a network, against a local registry of its own (workerd, on a port of its own): an owner removes
 * a server, a removed trust rule takes the servers it let in with it, and another network's token lets in only the
 * server that signed it. Members are instances as a connector is one: an Ed25519 key that signs its requests, and a
 * control channel that says hello. Each check reads the network's key set, which backends verify tokens against.
 */
import { BunServices } from "@effect/platform-bun";
import { proof, proofHeaders } from "@minekube/network/Registry";
import { RegistryApi } from "@minekube/network/RegistryApi";
import { describe, expect, test } from "bun:test";
import { Array, Clock, ConfigProvider, Effect, FileSystem, Layer, Path, Schedule, Schema, Stream, String } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SignJWT } from "jose";
import { api, localRegistry } from "./registry.ts";

/** A port nothing listens on now, for the test's own registry. */
const freePort = Effect.sync(() => {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = listener;
  listener.stop(true);
  return port;
});

const hex = (bytes: Uint8Array) => Array.join(Array.map(Array.fromIterable(bytes), (byte) => String.padStart(byte.toString(16), 2, "0")), "");

/** Why the registry refused: the reason it gave, or what failed. */
const refusal = (error: { readonly _tag: string }) => ("reason" in error && typeof error.reason === "string" ? error.reason : error._tag);

const KeySet = Schema.Struct({ keys: Schema.Array(Schema.Struct({ kid: Schema.String })) });

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** What the registry sent on an instance's control channel, and the close code once it closed it. */
interface Channel {
  readonly messages: string[];
  closed: number | undefined;
}

/** An instance: a key, requests signed with it, and its control channel with what the registry said there. */
const instance = (registry: string) =>
  Effect.gen(function* () {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const raw = yield* Effect.promise(() => crypto.subtle.exportKey("raw", pair.publicKey));
    const id = hex(new Uint8Array(raw));
    const jwk = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", pair.publicKey));
    const signed = Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      const signature = yield* Effect.promise(() => crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(proof(id, at))));
      return { [proofHeaders.id]: id, [proofHeaders.at]: `${at}`, [proofHeaders.signature]: hex(new Uint8Array(signature)) };
    });
    const client = yield* HttpApiClient.make(RegistryApi, {
      baseUrl: registry,
      transformClient: HttpClient.mapRequestEffect((request) => Effect.map(signed, (headers) => HttpClientRequest.setHeaders(request, headers))),
    });
    const channel: Channel = { messages: [], closed: undefined };
    const connect = Effect.flatMap(signed, (headers) =>
      Effect.callback<void>((resume) => {
        channel.closed = undefined;
        // Bun's WebSocket takes headers, as a connector sends them; the DOM's type, which wins here, knows only protocols.
        const options: Bun.WebSocketOptions = { headers };
        const socket: WebSocket = Reflect.construct(WebSocket, [`${String.replace(/^http/u, "ws")(registry)}/v1/connect`, options]);
        socket.addEventListener("open", () => {
          socket.send(`{"_tag":"Hello","labels":{},"platform":"paper","version":"test","load":{"ready":true,"players":0,"maxPlayers":0},"addrs":[]}`);
          resume(Effect.void);
        });
        socket.addEventListener("message", (event) => void channel.messages.push(globalThis.String(event.data)));
        socket.addEventListener("close", (event) => void (channel.closed = event.code));
        return Effect.sync(() => socket.close());
      }));
    /** A token of `issuer` with this key, as its connector makes them: `sub` and `kid` its id. */
    const token = (issuer: string, audience: string, subject = id) =>
      Effect.promise(() =>
        new SignJWT({}).setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: id }).setIssuer(issuer).setSubject(subject).setAudience(audience)
          .setIssuedAt().setExpirationTime("5m").sign(pair.privateKey));
    const publicKey = { kty: "OKP", crv: "Ed25519", x: jwk.x ?? "", kid: id, alg: "EdDSA", use: "sig" } as const;
    return { id, client, channel, connect, token, publicKey };
  });

const services = Layer.mergeAll(
  FetchHttpClient.layer,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

describe("network membership", () => {
  test("an owner removes a server, a removed trust rule takes its servers along, another network's token admits only its signer", () =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const port = yield* freePort;
      // mk is the local registry's admin, with a key of its own in this home.
      const asMk = Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home })));
      const registry = yield* asMk(localRegistry(path.join(home, "registry.log"), port));
      const admin = yield* asMk(api(registry));
      const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const keysOf = (network: string) =>
        http.get(`${registry}/n/${network}/jwks`).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(KeySet)),
          Effect.map((set) => Array.map(set.keys, (key) => key.kid)),
        );
      /** The network's key set once it lists (or no longer lists) `id`, as the registry gets there. */
      const until = (network: string, id: string, listed: boolean) =>
        keysOf(network).pipe(
          Effect.filterOrFail((kids) => kids.includes(id) === listed, () => Waiting.make({ reason: `${network} ${listed ? "lacks" : "still lists"} ${id}` })),
          Effect.retry(Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
        );
      const joinWith = (member: Effect.Success<ReturnType<typeof instance>>, network: string, token: string) =>
        member.client.join.join({ payload: { network, token } });

      // A server joins alpha with an invite and connects: it is in alpha's key set.
      const lobby = yield* instance(registry);
      const invite = yield* admin.admin.invite({ payload: { network: "alpha", lifetime: 3600 } });
      yield* joinWith(lobby, "alpha", invite.token);
      yield* lobby.connect;
      yield* until("alpha", lobby.id, true);

      // The owner removes it, by the start of its id as `mk instances` shows it: out of the key set, its channel
      // closed, and back to waiting for a network.
      const mk = (...args: ReadonlyArray<string>) =>
        Effect.scoped(Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const env = { MINEKUBE_HOME: home, MINEKUBE_REGISTRY: registry };
          const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [`${import.meta.dir}/cli.ts`, ...args], { env, extendEnv: true, stdin: "ignore" }));
          const output = yield* Stream.mkString(Stream.decodeText(handle.all));
          const code: number = yield* handle.exitCode;
          return { code, output };
        }));
      const listed = yield* mk("instances", "--network", "alpha");
      expect(listed.output).toContain(String.slice(lobby.id, 0, 12));
      const removed = yield* mk("instances", "remove", String.slice(lobby.id, 0, 12), "--network", "alpha");
      expect(removed).toEqual({ code: 0, output: `${String.slice(lobby.id, 0, 12)} is out of alpha: its tokens no longer verify, and it waits for a network again\n` });
      yield* until("alpha", lobby.id, false);
      const instances = yield* admin.admin.instances({ query: { network: "alpha" } });
      expect(Array.map(instances, (listed) => listed.id)).not.toContain(lobby.id);
      yield* Effect.sync(() => lobby.channel.closed).pipe(
        Effect.filterOrFail((code) => code !== undefined, () => Waiting.make({ reason: "the channel is open" })),
        Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "5 seconds" }))),
      );
      lobby.channel.messages.length = 0;
      yield* lobby.connect;
      yield* Effect.sync(() => lobby.channel.messages).pipe(
        Effect.filterOrFail((messages) => Array.some(messages, String.includes("\"Unclaimed\"")), () => Waiting.make({ reason: "no code yet" })),
        Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "5 seconds" }))),
      );
      const again = yield* Effect.flip(admin.admin.remove({ query: { network: "alpha", id: lobby.id } }));
      expect(again._tag).toBe("NotFound");

      // beta trusts alpha's tokens for arena: arena may move over by itself.
      const arena = yield* instance(registry);
      const arenaInvite = yield* admin.admin.invite({ payload: { network: "alpha", lifetime: 3600 } });
      yield* joinWith(arena, "alpha", arenaInvite.token);
      yield* arena.connect;
      yield* until("alpha", arena.id, true);
      const alpha = `${registry}/n/alpha`;
      yield* admin.admin.trust({ payload: { network: "beta", rule: { issuer: alpha, audience: "beta", subject: arena.id, match: "exact", jwks: { keys: [arena.publicKey] }, labels: { from: "alpha" } } } });

      // A token arena signed is no ticket for another key: neither as arena's token, nor naming the other key.
      const stranger = yield* instance(registry);
      const arenaToken = yield* arena.token(alpha, "beta");
      const asStranger = yield* Effect.flip(joinWith(stranger, "beta", arenaToken));
      expect(asStranger._tag).toBe("Forbidden");
      expect(asStranger.pipe(refusal)).toContain("only the server that signed it");
      const naming = yield* arena.token(alpha, "beta", stranger.id);
      const named = yield* Effect.flip(joinWith(stranger, "beta", naming));
      expect(named.pipe(refusal)).toContain("the token's subject is not the key that signed it");

      // Arena itself moves to beta with its own token: alpha lets it go.
      yield* joinWith(arena, "beta", arenaToken);
      yield* arena.connect;
      yield* until("beta", arena.id, true);
      yield* until("alpha", arena.id, false);

      // beta stops trusting alpha: the server that rule let in is out again.
      yield* admin.admin.distrust({ query: { network: "beta", issuer: alpha, subject: arena.id } });
      yield* until("beta", arena.id, false);
    }).pipe(
      Effect.scoped,
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
      Effect.provide([services, BunServices.layer]),
    )), 120_000);

  test("a member's public key is the JWK the registry lists", () =>
    Effect.runPromise(Effect.gen(function* () {
      const member = yield* instance("http://127.0.0.1:1");
      const raw = Base64Url.decode(member.publicKey.x);
      expect(raw._tag === "Success" ? hex(raw.success) : "").toBe(member.id);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
      Effect.provide(FetchHttpClient.layer),
    )));
});
