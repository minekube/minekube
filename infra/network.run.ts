import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Registry from "./src/Registry.ts";

/**
 * Minekube networks on Cloudflare: the registry (docs/connector.md). Local only so far, with
 * `bun run registry` (`alchemy dev`, workerd on http://localhost:4776) and local state; deploying it waits
 * for a decision on its domain and a Cloudflare state store.
 */
export default Alchemy.Stack(
  "minekube-network",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const registry = yield* Registry;
    return { url: registry.url };
  }),
);
