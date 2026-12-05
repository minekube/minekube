import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Registry from "./src/Registry.ts";

/**
 * The registry on this machine: `bun run dev` (`alchemy dev`, workerd on http://localhost:4776), with local
 * state and no Cloudflare account. `mk registry` and `mk server --network` start it. `infra/network.run.ts`
 * deploys the same Worker.
 */
export default Alchemy.Stack(
  "minekube-registry",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const registry = yield* Registry;
    return { url: registry.url };
  }),
);
