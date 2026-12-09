import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Web from "./src/Web.ts";
import * as StateStore from "./src/State.ts";

/** Minekube Games on Cloudflare: the web app with its world streams. `bun run deploy` builds the app first. */
export default Alchemy.Stack(
  "minekube-games",
  { providers: Cloudflare.providers(), state: StateStore.state },
  Effect.gen(function* () {
    const web = yield* Web;
    return { url: web.url };
  }),
);
