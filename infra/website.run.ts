import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Developers from "./src/Developers.ts";
import Website from "./src/Website.ts";
import * as StateStore from "./src/State.ts";

/**
 * minekube.com per stage: the site from `apps/platform/website` behind its Worker (`src/Website.ts`) and the archived
 * developers.minekube.com (`src/Developers.ts`). `staging` serves staging.minekube.com, `prod` minekube.com, which
 * sends what it lacks to the old Connect site at connect.minekube.com. `bun run website:staging:plan`, then
 * `bun run website:staging:deploy`; each builds
 * the site for its stage first. Prod only with the owner's go-ahead.
 */
export default Alchemy.Stack(
  "minekube-website",
  { providers: Cloudflare.providers(), state: StateStore.state },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const website = yield* Website;
    const developers = yield* Developers;
    if (stage !== "prod") return { url: website.url, developers: developers.url };
    // minekube.com by a zone route rather than a custom domain: its proxied record stays, and the route that sent it
    // to connect.minekube.com (minekube-temporary-redirect's) is adopted (`--adopt`) and pointed at the Website in one
    // update, so the name answers throughout the switch.
    const zone = Cloudflare.Zone.Zone.lookup({ name: "minekube.com" });
    yield* Cloudflare.Workers.WorkerRoute("WebsiteRoute", { zoneId: zone.zoneId, pattern: "minekube.com/*", script: website.workerName });
    return { url: "https://minekube.com", developers: developers.url };
  }),
);
