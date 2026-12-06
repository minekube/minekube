import { Instance } from "@minekube/paper";
import { Context, Effect, Layer, String } from "effect";
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { FriendsApi } from "./FriendsApi.ts";

// The friends backend as the lobby calls it: an Effect RPC client over one WebSocket to the Worker, which reconnects
// on its own. Each connection shows a new instance token, so the Worker knows which server of the network it is.

/** The backend's RPCs, as `FriendsApi` declares them; each fails with `RpcClientError` while the Worker is unreachable. */
export class Backend extends Context.Service<Backend, RpcClient.FromGroup<typeof FriendsApi, RpcClientError.RpcClientError>>()("@minekube/example-friends/Backend") {}

/** Where the Worker takes servers' connections, under its URL: `ws://` or `wss://` as the URL is `http` or `https`. */
export const socketUrl = (url: string) => `${String.replace(/^http/u, "ws")(url)}/servers`;

/**
 * The WebSocket protocols a server offers: `friends`, which the Worker answers, then its token. A header, so the token
 * stays out of the URL and the logs that keep URLs; a browser's WebSocket can send no other header.
 */
export const protocols = (token: string) => ["friends", token];

/**
 * The backend at the Worker's `url`, with the token `token` gives, asked again on each connect. The Worker refuses a
 * connection without a valid token, and closes one when its token runs out; the client connects again either way, so
 * a server that joins a network later connects then.
 */
export const layerAt = (url: string, token: Effect.Effect<string>) =>
  Layer.effect(Backend, RpcClient.make(FriendsApi)).pipe(
    Layer.provide(RpcClient.layerProtocolSocket({ retryTransientErrors: true })),
    Layer.provide([
      Layer.effect(Socket.Socket, Effect.gen(function* () {
        const open = yield* Socket.WebSocketConstructor;
        return yield* Socket.fromWebSocket(Effect.acquireRelease(
          Effect.map(token, (current) => open(socketUrl(url), protocols(current))),
          (socket) => Effect.sync(() => socket.close(1000)),
        ));
      })),
      RpcSerialization.layerJson,
    ]),
  );

/** The backend at the Worker's `url`, with this server's instance tokens for that URL. */
export const layer = (url: string) =>
  layerAt(url, Instance.token({ audience: url }).pipe(
    Effect.tapError((error) => Effect.logWarning(`Friends: ${error.message}`)),
    Effect.orElseSucceed(() => ""),
  )).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
