import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Registry from "@minekube/registry/Registry";

/**
 * Minekube networks on Cloudflare: the registry from `apps/registry` (docs/connector.md). `bun run
 * network:plan`, then `bun run network:deploy`; not deployed yet, as its domain is still open. Locally it
 * runs from `apps/registry` alone.
 */
export default Alchemy.Stack(
  "minekube-network",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const registry = yield* Registry;
    return { url: registry.url };
  }),
);
