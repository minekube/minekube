/// <reference types="@cloudflare/workers-types" />
/**
 * The friends Worker: servers of the network connect at `/servers` with a WebSocket and their instance token (its
 * second protocol, after `friends`), and one Durable Object holds the friendships and who is online. The Worker
 * checks the token before the object sees the connection, and tells it which server it is.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Effect, Schema } from "effect";
import { HttpBody, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Caller from "./Caller.ts";
import * as Friends from "./Friends.ts";
import { friendsWorker } from "./Reference.ts";

/**
 * The friends network, whose servers this Worker trusts: declared next to it, as Alchemy declares a Bucket next to
 * the Worker that uses it. `<name>.<domain>` for players: `friends` in production, one of its own in every other
 * stage (`friends-staging`, `friends-dev_robin`), so stages never meet.
 */
export const Network = Minekube.Network("Network", Effect.gen(function* () {
  const stage = yield* Alchemy.Stage;
  return { name: stage === "prod" ? "friends" : `friends-${stage}` };
}));

/** How the Worker tells the object which server a connection is from; only the Worker can reach the object. */
const callerHeader = "x-friends-caller";
const CallerJson = Schema.fromJsonString(Friends.Caller);

/** The friendships and who is online, in one object: each connection is a server, the object its RPC server. */
export class FriendsObject extends Cloudflare.DurableObject<FriendsObject>()(
  "Friends",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    // oxlint-disable-next-line effecttsgo/return-effect-in-gen -- the Durable Object API takes an Effect of an Effect.
    return Effect.sync(() => {
      const backend = Friends.make(state.storage.kv);
      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const caller = yield* Schema.decodeEffect(CallerJson)(request.headers[callerHeader]);
          // Not `Cloudflare.upgrade`: its sockets are hibernatable, which deliver messages to handlers, not to the
          // listeners an RPC socket reads, and the object keeps who is online in memory, so it must not hibernate.
          const pair = new WebSocketPair();
          const client = pair[0];
          const server = pair[1];
          yield* Effect.forkDetach(Friends.serve(backend, caller, Effect.sync(() => {
            server.accept();
            return server;
          })));
          // The server offered `friends` and its token as protocols; the object answers `friends`, never the token.
          return HttpServerResponse.setBody(
            HttpServerResponse.empty({ status: 101 }),
            HttpBody.raw(new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": Caller.protocol } })),
          );
        }).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("Connect through the Worker", { status: 400 }))),
      };
    });
  }),
) {}

export default class FriendsWorker extends Cloudflare.Worker<FriendsWorker>()(
  friendsWorker.LogicalId,
  { main: import.meta.url, compatibility: { date: "2026-11-01" } },
  Effect.gen(function* () {
    const friends = yield* FriendsObject;
    // A binding: deployed, this Worker trusts the network's servers, with its own URL as the audience of their tokens;
    // here, the issuer, the audience and the network's keys, read again as they change (a removed server gets no new
    // connection after a minute, and its open one closes with its token, 5 minutes at most).
    const servers = yield* Minekube.TrustServers(Network);
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://worker");
        if (url.pathname !== "/servers") return HttpServerResponse.text("Friends: servers connect at /servers", { status: 404 });
        if (request.headers["upgrade"] !== "websocket") return HttpServerResponse.text("Connect with a WebSocket", { status: 426 });
        // The token comes as the WebSocket's second protocol, not in the URL, which logs keep.
        return yield* Caller.verify(Caller.tokenOf(request.headers["sec-websocket-protocol"] ?? null), servers).pipe(
          // What the verifier just made a caller of encodes.
          Effect.flatMap((caller) => Effect.orDie(Schema.encodeEffect(CallerJson)(caller))),
          Effect.flatMap((caller) => friends.getByName("friends").fetch(request.modify({ headers: { ...request.headers, [callerHeader]: caller } }))),
          Effect.catchTag("Unauthorized", (error) => Effect.succeed(HttpServerResponse.text(error.reason, { status: 401 }))),
        );
      }),
    };
  }).pipe(Effect.provide(Minekube.TrustServersJwks)),
) {}
