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
export const socketUrl = (url: string, token: string) => `${String.replace(/^http/u, "ws")(url)}/servers?token=${token}`;

/**
 * The backend at the WebSocket address `address` gives, asked again on each reconnect. The Worker refuses a
 * connection without a valid token, and the client tries again, so a server that joins a network later connects then.
 */
export const layerAt = (address: Effect.Effect<string>) =>
  Layer.effect(Backend, RpcClient.make(FriendsApi)).pipe(
    Layer.provide(RpcClient.layerProtocolSocket({ retryTransientErrors: true })),
    Layer.provide([Socket.layerWebSocket(address), RpcSerialization.layerJson]),
  );

/** The backend at the Worker's `url`, with this server's instance tokens for that URL. */
export const layer = (url: string) =>
  layerAt(Instance.token({ audience: url }).pipe(
    Effect.tapError((error) => Effect.logWarning(`Friends: ${error.message}`)),
    Effect.orElseSucceed(() => ""),
    Effect.map((token) => socketUrl(url, token)),
  )).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
