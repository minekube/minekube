/**
 * The host's half of hosting a network: what it offers to run for it, at most (`PUT /v1/networks/:network/hosts/:host`),
 * until `limits.until` if it says. The host's owner (or an admin of the API) writes it; the network's half is the role
 * `uses` for the host (`Minekube.Access`), and instances run where both are there. A host announces what it serves
 * (`Capabilities`) on its own; a stack only grants it, and an instance the grant does not allow is the API's to refuse,
 * as the plan of the instance already says (`Instance`).
 */
import type { Grant as GrantLimits } from "@minekube/network/Instances";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import { MinekubeApi } from "./Api.ts";

export interface GrantProps {
  readonly network: string;
  /** The host's id at the API (`Minekube.Host`). */
  readonly host: string;
  readonly limits: GrantLimits;
}

export interface GrantAttributes {
  readonly network: string;
  readonly host: string;
}

export interface Grant extends Resource<"Minekube.Grant", GrantProps, GrantAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Grant = Resource<Grant>("Minekube.Grant");

export const GrantProvider =
  Provider.effect(Grant, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    return {
      stables: ["network", "host"],
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        return news.network !== olds.network || news.host !== olds.host ? { action: "replace" as const } : undefined;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        yield* api.call((client) => client.grant.grant({ params: { network: news.network, host: news.host }, payload: news.limits }));
        return { network: news.network, host: news.host };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.grant.revoke({ params: { network: output.network, host: output.host } })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
