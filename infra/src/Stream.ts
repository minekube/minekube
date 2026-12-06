import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as Snapshot from "@minekube/view/Snapshot";
import { Array, Effect, String } from "effect";
import { HttpServerRequest } from "effect/http";

/** workerd's pair for answering a WebSocket message without waking the object. */
declare const WebSocketRequestResponsePair: typeof cf.WebSocketRequestResponsePair;

/**
 * One world stream, for every viewer of it. Its publisher (`mk share`) sends the stream's lines
 * only while someone watches: the relay tells it `watched` (send what a late viewer needs, then
 * every line) and `unwatched` (stop). Without viewers nothing arrives but the publisher's `ping`,
 * which Cloudflare answers itself, so the object hibernates and costs nothing.
 *
 * A viewer who joins a live stream gets the condensed stream so far (`Snapshot`) from here, then
 * each message as it comes. Kept in memory only: the first viewer, or one who wakes the object,
 * gets it from the publisher instead.
 */
export class Stream extends Cloudflare.DurableObject<Stream>()(
  "Stream",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    // Alchemy's two phases: the class sets up once, then returns the Effect each instance runs.
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.gen(function* () {
      const snapshot = Snapshot.make();
      let live = false;
      yield* state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

      const tell = (message: "watched" | "unwatched") =>
        Effect.gen(function* () {
          // Paused, the publisher stops sending, so the snapshot here goes stale.
          if (message === "unwatched") live = false;
          for (const publisher of yield* state.getWebSockets("publisher")) yield* publisher.send(message);
        });
      const viewersBesides = (socket?: Cloudflare.WebSocket) =>
        Effect.map(state.getWebSockets("viewer"), (viewers) => Array.filter(viewers, (viewer) => viewer.ws !== socket?.ws).length);
      const left = Effect.fn(function* (socket: Cloudflare.WebSocket) {
        if ((yield* state.getTags(socket.ws)).includes("viewer") && (yield* viewersBesides(socket)) === 0) yield* tell("unwatched");
      });

      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const publishing = String.endsWith(new URL(request.url, "http://stream").pathname, "/publish");
          if (publishing) {
            for (const earlier of yield* state.getWebSockets("publisher")) yield* earlier.close(1000, "Another publisher took over");
            const [response, socket] = yield* Cloudflare.upgrade({ tags: ["publisher"] });
            yield* socket.send((yield* viewersBesides()) > 0 ? "watched" : "unwatched");
            return response;
          }
          const watched = (yield* viewersBesides()) > 0;
          const [response, socket] = yield* Cloudflare.upgrade({ tags: ["viewer"] });
          // While the publisher sends, the snapshot here is current; otherwise it sends everything.
          if (watched && live) {
            const lines = yield* Effect.orDie(snapshot.lines);
            for (const message of Snapshot.messages(lines)) yield* socket.send(message);
          } else yield* tell("watched");
          return response;
        }),
        webSocketMessage: Effect.fn(function* (socket: Cloudflare.WebSocket, message: string | Uint8Array) {
          if (!(yield* state.getTags(socket.ws)).includes("publisher")) return;
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          if (text === "ping") return;
          live = true;
          for (const line of String.split(text, "\n")) if (line !== "") yield* Effect.orDie(snapshot.add(line));
          for (const viewer of yield* state.getWebSockets("viewer")) yield* viewer.send(text);
        }),
        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          yield* left(socket);
          yield* socket.close(code === 1005 ? 1000 : code, reason);
        }),
        webSocketError: Effect.fn(function* (socket: Cloudflare.WebSocket) {
          yield* left(socket);
        }),
      };
    });
  }),
) {}
