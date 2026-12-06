/// <reference types="@cloudflare/workers-types" />
/**
 * The friends Worker: servers of the network connect at `/servers` with a WebSocket and their instance token (its
 * second protocol, after `friends`), and one Durable Object holds the friendships and who is online. The Worker
 * checks the token before the object sees the connection, and tells it which server it is.
 */
import { DurableObject } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import { createRemoteJWKSet } from "jose";
import * as Caller from "./Caller.ts";
import * as Friends from "./Friends.ts";

interface Env {
  readonly FRIENDS: DurableObjectNamespace<FriendsObject>;
  /** The network's issuer, `<registry>/n/<network>`: only its servers get in (`issuer()` in vite.config.ts). */
  readonly ISSUER: string;
  /** This Worker's own URL, the audience a server asks its tokens for. */
  readonly AUDIENCE: string;
}

/** How the Worker tells the object which server a connection is from; only the Worker can reach the object. */
const callerHeader = "x-friends-caller";
const CallerJson = Schema.fromJsonString(Friends.Caller);

export class FriendsObject extends DurableObject<Env> {
  readonly #backend = Friends.make(this.ctx.storage.kv);

  override fetch(request: Request): Promise<Response> {
    return Effect.runPromise(Schema.decodeUnknownEffect(CallerJson)(request.headers.get(callerHeader)).pipe(
      Effect.map((caller) => {
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        Effect.runFork(Friends.serve(this.#backend, caller, Effect.sync(() => {
          server.accept();
          return server;
        })));
        // The server offered `friends` and its token as protocols; the Worker answers `friends`, never the token.
        return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": Caller.protocol } });
      }),
      Effect.orElseSucceed(() => new Response("Connect through the Worker", { status: 400 })),
    ));
  }
}

/**
 * The network's keys, read again when a token names a key not seen yet, and at least every minute: a server removed
 * from the network (`mk instances remove`) gets no new connection after that, and its open one closes when its token
 * runs out, 5 minutes at most.
 */
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const trust = (env: Env): Caller.Trust => {
  const known = keys.get(env.ISSUER) ?? createRemoteJWKSet(new URL(`${env.ISSUER}/jwks`), { cacheMaxAge: 60_000 });
  keys.set(env.ISSUER, known);
  return { issuer: env.ISSUER, audience: env.AUDIENCE, keys: known };
};

const route = (request: Request, env: Env) => {
  const url = new URL(request.url);
  if (url.pathname !== "/servers") return Effect.succeed(new Response("Friends: servers connect at /servers", { status: 404 }));
  if (request.headers.get("Upgrade") !== "websocket") return Effect.succeed(new Response("Connect with a WebSocket", { status: 426 }));
  // The token comes as the WebSocket's second protocol, not in the URL, which logs keep.
  return Caller.verify(Caller.tokenOf(request.headers.get("Sec-WebSocket-Protocol")), trust(env)).pipe(
    Effect.flatMap(Schema.encodeEffect(CallerJson)),
    Effect.flatMap((caller) => {
      const headers = new Headers(request.headers);
      headers.set(callerHeader, caller);
      return Effect.promise(() => env.FRIENDS.getByName("friends").fetch(new Request(request, { headers })));
    }),
    Effect.catchTag("Unauthorized", (error) => Effect.succeed(new Response(error.reason, { status: 401 }))),
  );
};

export default {
  fetch: (request, env) => Effect.runPromise(route(request, env)),
} satisfies ExportedHandler<Env>;
