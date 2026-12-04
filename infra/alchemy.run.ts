import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import { Path } from "effect/Path";

export default Alchemy.Stack(
  "Minekube",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const path = yield* Path;
    const website = yield* Cloudflare.Website.Vite("Website", {
      rootDir: path.resolve(import.meta.dirname, "../apps/web"),
    });

    return { websiteUrl: website.url };
  }),
);
