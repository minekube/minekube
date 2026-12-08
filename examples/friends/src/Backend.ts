import * as Minekube from "@minekube/alchemy";
import { friendsWorker } from "../worker/Reference.ts";
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Layer, Option, Queue, Ref, Schema, Scope, String } from "effect";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { FriendsApi, type PlayerId } from "./FriendsApi.ts";

// The friends backend as the lobby calls it: an Effect RPC client over a WebSocket to the Worker, which reconnects on
// its own. Each connection shows a new instance token, so the Worker knows which server of the network it is. Before
// the token runs out, the lobby opens a new connection, announces its players there, and only then closes the old
// one, so they never go offline in between.

/** One connection's client of the backend's RPCs; each fails with `RpcClientError` while the Worker is unreachable. */
type Client = RpcClient.FromGroup<typeof FriendsApi, RpcClientError.RpcClientError>;

/** The backend's RPCs, as `FriendsApi` declares them, each over the connection that is current when it is called. */
const calls = (current: Effect.Effect<Client>) => ({
  Joined: (payload: Parameters<Client["Joined"]>[0]) => Effect.flatMap(current, (client) => client.Joined(payload)),
  Left: (payload: Parameters<Client["Left"]>[0]) => Effect.flatMap(current, (client) => client.Left(payload)),
  Add: (payload: Parameters<Client["Add"]>[0]) => Effect.flatMap(current, (client) => client.Add(payload)),
  List: (payload: Parameters<Client["List"]>[0]) => Effect.flatMap(current, (client) => client.List(payload)),
});

/** The backend's RPCs, as `FriendsApi` declares them; each fails with `RpcClientError` while the Worker is unreachable. */
export class Backend extends Context.Service<Backend, ReturnType<typeof calls>>()("@minekube/example-friends/Backend") {}

/** Where the Worker takes servers' connections, under its URL: `ws://` or `wss://` as the URL is `http` or `https`. */
export const socketUrl = (url: string) => `${String.replace(/^http/u, "ws")(url)}/servers`;

/**
 * The WebSocket protocols a server offers: `friends`, which the Worker answers, then its token. A header, so the token
 * stays out of the URL and the logs that keep URLs; a browser's WebSocket can send no other header.
 */
export const protocols = (token: string) => ["friends", token];

/** A player on this server, as the backend hears of them. */
export interface Here {
  readonly player: PlayerId;
  readonly name: string;
}

/** Whether a failure is more than an interruption, as when a connection's scope closes. */
const failed = <E>(cause: Cause.Cause<E>) => !Cause.hasInterruptsOnly(cause);

/** How long a connector's token lasts, in seconds: the Worker closes a connection then, whatever `exp` a token says. */
const lifetime = 300;

/** What the lobby reads of its own token, unverified: when it was made and when it runs out (Unix seconds). */
const Claims = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(Schema.Struct({ iat: Schema.Finite, exp: Schema.Finite }))));

/** When the Worker closes a connection made with `token` (Unix ms), as it reads the token; none for one it cannot read. */
export const closesAt = (token: string): Option.Option<number> =>
  Option.map(
    Option.flatMap(Option.fromNullishOr(String.split(token, ".")[1]), Schema.decodeUnknownOption(Claims)),
    ({ iat, exp }) => Math.min(exp, iat + lifetime) * 1000,
  );

/** When the lobby replaces a connection with a new one: how long before its token runs out, and how long the old one finishes the calls it has. */
export interface Renewal {
  readonly before: Duration.Input;
  readonly drain: Duration.Input;
}

/** A minute before the token runs out, as the Worker's clock may be up to 30 seconds ahead; 5 seconds for calls under way. */
const renewal: Renewal = { before: "60 seconds", drain: "5 seconds" };

/**
 * The backend at the Worker's `url`, with the token `token` gives, asked again on each connect. The Worker refuses a
 * connection without a valid token, and closes one when its token runs out; the client connects again either way, so
 * a server that joins a network later connects then. On each connection it announces the players `online` gives, as
 * the backend takes a server's players offline with the connection that announced them. `renew` says when it
 * replaces a connection before its token runs out.
 */
export const layerAt = <R>(url: string, token: Effect.Effect<string>, online: Effect.Effect<ReadonlyArray<Here>, never, R>, renew: Renewal = renewal) =>
  Layer.effect(Backend, Effect.gen(function* () {
    const open = yield* Socket.WebSocketConstructor;
    const outer = yield* Effect.scope;

    /**
     * A connection to the Worker in its own scope, its client, and when the Worker closes it, by the token it showed
     * last. `announced` once it announced the players on its first connect.
     */
    const connection = Effect.gen(function* () {
      const scope = yield* Scope.fork(outer);
      const closes = yield* Ref.make(Option.none<number>());
      const connects = yield* Queue.unbounded<void>();
      const announced = yield* Deferred.make<void>();
      const signed = Effect.tap(token, (current) => Ref.set(closes, closesAt(current)));
      const socket = Layer.effect(Socket.Socket, Socket.fromWebSocket(Effect.acquireRelease(
        Effect.map(signed, (current) => open(socketUrl(url), protocols(current))),
        (opened) => Effect.sync(() => opened.close(1000)),
      )));
      // Hooks run inside the client's reader, before it reads: the announcing waits for them in its own fiber.
      const hooks = Layer.succeed(RpcClient.ConnectionHooks, { onConnect: Effect.asVoid(Queue.offer(connects, undefined)), onDisconnect: Effect.void });
      const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(Layer.provide([socket, hooks, RpcSerialization.layerJson]));
      const services = yield* Scope.provide(Layer.build(protocol), scope);
      const client = yield* Scope.provide(Effect.provideContext(RpcClient.make(FriendsApi), services), scope);
      const announce = Effect.flatMap(online, (players) =>
        Effect.forEach(players, ({ player, name }) =>
          client.Joined({ player, name }).pipe(Effect.catch((error) => Effect.logWarning(`Friends: announcing ${name} failed: ${error.message}`))), { concurrency: 1, discard: true }));
      // One connect's announcing that fails ends no other: logged, and the next connect announces again.
      const announcing = Effect.andThen(Queue.take(connects), announce).pipe(
        Effect.andThen(Deferred.succeed(announced, undefined)),
        Effect.catchCauseIf(failed, (cause) => Effect.logWarning("Friends: announcing the players failed", cause)),
      );
      yield* Effect.forkIn(Effect.forever(announcing), scope);
      return { client, scope, closes, announced };
    });

    const first = yield* connection;
    const current = yield* Ref.make(first);

    /**
     * Waits until the current connection's token runs out in `renew.before`, then opens a new one, has it announce
     * the players, makes it current, and closes the old one once its calls under way finished.
     */
    const renewing = Effect.gen(function* () {
      const old = yield* Ref.get(current);
      const closes = yield* Ref.get(old.closes);
      const now = yield* Clock.currentTimeMillis;
      const due = Option.map(closes, (at) => at - Duration.toMillis(Duration.fromInputUnsafe(renew.before)));
      // No token it can read yet: it looks again soon, as one connects.
      if (Option.isNone(due) || due.value > now) return yield* Effect.sleep(Option.match(due, { onNone: () => Duration.seconds(1), onSome: (at) => Duration.millis(at - now) }));
      const next = yield* connection;
      yield* Deferred.await(next.announced);
      yield* Ref.set(current, next);
      yield* Effect.sleep(renew.drain);
      yield* Scope.close(old.scope, Exit.void);
    });
    yield* Effect.forkScoped(Effect.forever(renewing.pipe(Effect.catchCauseIf(failed, (cause) => Effect.logWarning("Friends: renewing the connection failed", cause)))));

    return calls(Effect.map(Ref.get(current), ({ client }) => client));
  }));

/**
 * Where the friends backend is, and this server's tokens for it: what the lobby needs from whoever deploys it. A
 * token names the backend's URL as its audience, so it opens that backend only.
 */
export class BackendEndpoint extends Context.Service<BackendEndpoint, {
  readonly url: string;
  readonly token: Effect.Effect<string, Minekube.TokenUnavailable>;
}>()("@minekube/example-friends/Backend/BackendEndpoint") {}

/**
 * This project's friends Worker as the endpoint. A binding: deployed, the Worker trusts the servers of the network
 * the lobby goes to (`Minekube.TrustServers` on its side); on the server, its URL and the server's instance tokens
 * for it (`Minekube.ServerTokenInstance`: the connector's).
 */
export const FriendsWorkerEndpoint = Layer.effect(BackendEndpoint, Minekube.ServerToken(friendsWorker)).pipe(
  Layer.provide(Minekube.ServerTokenInstance),
);

/** The backend at the endpoint, announcing the players `online` gives. */
export const layer = <R>(endpoint: BackendEndpoint["Service"], online: Effect.Effect<ReadonlyArray<Here>, never, R>) =>
  layerAt(endpoint.url, endpoint.token.pipe(
    Effect.tapError((error) => Effect.logWarning(`Friends: ${error.message}`)),
    Effect.orElseSucceed(() => ""),
  ), online).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
