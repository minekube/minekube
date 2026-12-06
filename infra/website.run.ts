import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Developers from "./src/Developers.ts";
import Website from "./src/Website.ts";

/**
 * minekube.com per stage: the site from `apps/website` behind its Worker (`src/Website.ts`) and the archived
 * developers.minekube.com (`src/Developers.ts`). `staging` serves website.staging.minekube.net, `prod` minekube.com and
 * the old host connect.minekube.com. `bun run website:staging:plan`, then `bun run website:staging:deploy`; each builds
 * the site for its stage first. Prod only with the owner's go-ahead.
 */
export default Alchemy.Stack(
  "minekube-website",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const website = yield* Website;
    const developers = yield* Developers;
    return { url: website.url, developers: developers.url };
  }),
);
