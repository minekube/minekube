import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Api from "./src/Api.ts";

/**
 * The Minekube API on this machine: `bun run dev` (`alchemy dev`, workerd on http://localhost:4776), with local
 * state and no Cloudflare account. `mk api` and `mk server --network` start it. `infra/network.run.ts`
 * deploys the same Worker.
 */
export default Alchemy.Stack(
  "minekube-api",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const api = yield* Api;
    return { url: api.url };
  }),
);
