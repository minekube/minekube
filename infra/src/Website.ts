import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Website from "@minekube/website/Website";
import { Stage } from "alchemy/Stage";
import { Effect, Option, Predicate } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

/** A Workers binding that answers requests, such as the assets binding. */
interface Fetcher {
  readonly fetch: (request: Request) => Promise<Response>;
}
const isFetcher = (value: unknown): value is Fetcher => Predicate.hasProperty(value, "fetch") && Predicate.isFunction(value.fetch);

/** Where a stage serves the site, and the old site it sends what it lacks to. */
const placement = (stage: string) => {
  if (stage === "prod") {
    // minekube.com by the zone route `website.run.ts` declares; the other names are custom domains, where the Worker
    // sends every path to the same page on minekube.com. minekube.dev and www.minekube.dev are Minekube's, so nobody
    // else can put a developer site there.
    // connect.minekube.com stays the old Connect site's own Worker until its pages and dashboard move: a path this
    // site does not have goes there, as every minekube.com link did before. The Worker must never serve that name as
    // well, or the two would send a missing path back and forth.
    return {
      domain: { name: "www.minekube.com", aliases: ["minekube.dev", "www.minekube.dev"] },
      env: { MINEKUBE_LEGACY_SITE: "https://connect.minekube.com" },
    };
  }
  if (stage === "staging") return { domain: "staging.minekube.com" };
  return undefined;
};

/**
 * minekube.com: the site Astro builds into `apps/platform/website/dist`, served by Cloudflare's assets with this Worker in
 * front of every request. The Worker's answers (redirects, the old host, canonical .html URLs, content types, the
 * branded 404) are the site's own, in `apps/platform/website/worker/Website.ts`; `website.run.ts` deploys it per stage.
 */
export default class WebsiteWorker extends Cloudflare.Worker<WebsiteWorker>()(
  "Website",
  Effect.gen(function* () {
    const stage = yield* Stage;
    const place = placement(stage);
    if (place === undefined) return yield* Effect.die(`No stage "${stage}" for the website: deploy staging or prod. Locally, bun run dev in apps/platform/website.`);
    return {
      main: import.meta.url,
      ...place,
      workersDev: false,
      // the date Wrangler deployed it with, so the runtime behaves as before
      compatibility: { date: "2026-08-07" },
      // The account makes Workers private to the team; the site is for everyone.
      access: { policies: [{ decision: "bypass", include: ["everyone"] }] },
      // `bun run website:*` builds the site for the stage first (WEBSITE_STAGE decides the analytics).
      assets: { directory: "../apps/platform/website/dist", runWorkerFirst: true },
    };
  }),
  Effect.gen(function* () {
    const env = yield* Cloudflare.WorkerEnvironment;
    const legacy: unknown = env.MINEKUBE_LEGACY_SITE;
    const origins = Website.Origins.of({
      assets: (request) => {
        const assets: unknown = env.ASSETS;
        return isFetcher(assets)
          ? Effect.tryPromise({ try: () => assets.fetch(request), catch: (cause) => Website.OriginError.make({ origin: "assets", cause }) })
          : Effect.die("The Worker has no assets binding");
      },
      // The watch's answer passes through as it is, streamed with its length; an Effect HttpClient would re-stream it.
      // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- the platform's outbound fetch, with the request and response passed through untouched
      watch: (request) => Effect.tryPromise({ try: () => fetch(request), catch: (cause) => Website.OriginError.make({ origin: "watch", cause }) }),
      legacy: Predicate.isString(legacy) ? Option.some(legacy) : Option.none(),
    });
    return {
      fetch: Effect.gen(function* () {
        // On workerd the native request, untouched: the assets binding answers it as Cloudflare received it.
        const request = yield* Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => HttpServerRequest.toWeb(request));
        const response = yield* Effect.provideService(Website.respond(request), Website.Origins, origins);
        // Raw, so the response goes out as built: the assets' bodies keep their length.
        return HttpServerResponse.raw(response);
        // An origin that does not answer is a server error (500), as when the Wrangler Worker threw.
      }).pipe(Effect.orDie),
    };
  }),
) {}
