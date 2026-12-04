import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Snapshot from "@minekube/view/Snapshot";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";

/**
 * One world stream, for every viewer of it. Its publisher (`mk share`) sends the stream's lines;
 * every viewer gets what a late joiner needs (`Snapshot`), then each message as it comes. Kept in
 * memory only: woken without it (after a deploy or an eviction), it asks the publisher to send the
 * stream again.
 */
export class Stream extends Cloudflare.DurableObject<Stream>()(
  "Stream",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;

    return Effect.gen(function* () {
      const snapshot = Snapshot.make();
      for (const publisher of yield* state.getWebSockets("publisher")) yield* publisher.send("resend");

      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const publishing = new URL(request.url, "http://stream").pathname.endsWith("/publish");
          if (publishing) for (const earlier of yield* state.getWebSockets("publisher")) yield* earlier.close(1000, "Another publisher took over");
          const [response, socket] = yield* Cloudflare.upgrade({ tags: [publishing ? "publisher" : "viewer"] });
          if (!publishing) for (const message of Snapshot.messages(snapshot.lines())) yield* socket.send(message);
          return response;
        }),
        webSocketMessage: Effect.fn(function* (socket: Cloudflare.WebSocket, message: string | Uint8Array) {
          if (!(yield* state.getTags(socket.ws)).includes("publisher")) return;
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          for (const line of text.split("\n")) if (line !== "") snapshot.add(line);
          for (const viewer of yield* state.getWebSockets("viewer")) yield* viewer.send(text);
        }),
        webSocketClose: Effect.fn(function* (socket: Cloudflare.WebSocket, code: number, reason: string) {
          yield* socket.close(code === 1005 ? 1000 : code, reason);
        }),
      };
    });
  }),
) {}
