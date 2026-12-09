import * as Cloudflare from "@alchemy.run/cloudflare";

/**
 * Where Minekube's stacks keep their state: a state store Worker of their own in the Cloudflare account. Never the
 * account's default store (`alchemy-state-store`): it belongs to another system, and a bootstrap or migration of it
 * changes that system's deploys. `alchemy state ... --backend cloudflare --name <stateStore>` reads it.
 */
export const stateStore = "minekube-alchemy-state-store";

/** The stacks' state store. */
export const state = Cloudflare.state({ workerName: stateStore });
