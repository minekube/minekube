import * as Cloudflare from "@alchemy.run/cloudflare";
import { respondDevelopers } from "@minekube/website/Developers";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

/** Where a stage serves the archived host. Prod adopts the Worker that Wrangler deployed. */
const placement = (stage: string) => {
  if (stage === "prod") return { name: "redirect-minekube-developers", domain: "developers.minekube.com" };
  if (stage === "staging") return { domain: "developers.staging.minekube.com" };
  return undefined;
};

/**
 * developers.minekube.com, the archived host external links still point at: the Connect download redirects to the
 * latest Spigot jar, every other path to minekube.com (`apps/platform/website/worker/Developers.ts`). `website.run.ts` deploys
 * it with the site.
 */
export default class DevelopersWorker extends Cloudflare.Worker<DevelopersWorker>()(
  "Developers",
  Effect.gen(function* () {
    const stage = yield* Stage;
    const place = placement(stage);
    if (place === undefined) return yield* Effect.die(`No stage "${stage}" for developers.minekube.com: deploy staging or prod.`);
    return {
      main: import.meta.url,
      ...place,
      workersDev: false,
      // the date Wrangler deployed it with, so the runtime behaves as before
      compatibility: { date: "2026-07-30" },
      // The account makes Workers private to the team; old links come from everyone.
      access: { policies: [{ decision: "bypass", include: ["everyone"] }] },
    };
  }),
  Effect.succeed({
    fetch: Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest.pipe(Effect.flatMap((request) => HttpServerRequest.toWeb(request)), Effect.orDie);
      return HttpServerResponse.raw(respondDevelopers(request));
    }),
  }),
) {}
