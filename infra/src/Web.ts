import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect, Redacted, String } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Stream } from "./Stream.ts";

/**
 * The web app (`apps/platform/web`, built into `dist`) and the world streams behind it. Cloudflare serves
 * the app's files; this Worker answers `/streams/<id>` (a viewer's WebSocket) and
 * `/streams/<id>/publish` (the publisher's, with the key in `Authorization: Bearer <key>`).
 */
export default class Web extends Cloudflare.Worker<Web>()(
  "Web",
  {
    main: import.meta.url,
    // workers.dev is closed on this account; the app has its own name, next to the *.minekube.com wildcard.
    domain: "games.minekube.com",
    workersDev: false,
    assets: {
      directory: "../apps/platform/web/dist",
      runWorkerFirst: ["/streams/*"],
      notFoundHandling: "single-page-application",
    },
  },
  Effect.gen(function* () {
    const streams = yield* Stream;
    const key = yield* Config.Redacted("MINEKUBE_PUBLISH_KEY");

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const match = /^\/streams\/([\w-]{1,64})(\/publish)?$/.exec(new URL(request.url, "http://web").pathname);
        if (match === null) return HttpServerResponse.text("Not found", { status: 404 });
        const upgrade = request.headers.upgrade;
        if (upgrade === undefined || String.toLowerCase(upgrade) !== "websocket") return HttpServerResponse.text("Expected a WebSocket", { status: 426 });
        if (match[2] !== undefined && request.headers.authorization !== `Bearer ${Redacted.value(key)}`) {
          return HttpServerResponse.text("Unauthorized", { status: 401 });
        }
        return yield* streams.getByName(match[1]).fetch(request);
      }),
    };
  }),
) {}
