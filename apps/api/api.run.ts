import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Api from "./src/Api.ts";

/**
 * The Minekube API as Alchemy runs it locally, with local state and no Cloudflare account. `mk` builds the bundle it
 * runs on this machine from it (`tools/minekube-cli/api-bundle.ts`); `infra/network.run.ts` deploys the same Worker.
 */
export default Alchemy.Stack(
  "minekube-api",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url };
  }),
);
