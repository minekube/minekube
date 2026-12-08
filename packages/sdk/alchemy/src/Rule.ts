/**
 * A rule of a network: whom it trusts, stated in code. Today the one verb the API has, `join`: servers that show a
 * token of `issuer` for `audience` whose subject is `subject` (or starts with it) join the network, with `labels`
 * (`POST /v1/trust`). Removing the rule takes those servers out with it (`DELETE /v1/trust`).
 */
import type { TrustRule } from "@minekube/network/Registry";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect } from "effect";
import { MinekubeApi } from "./Api.ts";

export interface RuleProps {
  /** The network the rule is of. */
  readonly network: string;
  /** Whom it trusts: an OpenID issuer's tokens for an audience and a subject, as the API's `TrustRule` has them. */
  readonly trust: TrustRule;
}

export interface RuleAttributes {
  readonly network: string;
  readonly issuer: string;
  readonly subject: string;
}

export interface Rule extends Resource<"Minekube.Rule", RuleProps, RuleAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Rule = Resource<Rule>("Minekube.Rule");

export const RuleProvider =
  Provider.effect(Rule, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const find = (network: string, issuer: string, subject: string) =>
      Effect.map(api.call((client) => client.admin.rules({ query: { network } })), (rules) =>
        Array.findFirst(rules, (rule) => rule.issuer === issuer && rule.subject === subject));
    return {
      stables: ["network", "issuer", "subject"],
      // A rule is known by its network, issuer and subject: another one of them is another rule.
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        const moved = news.network !== olds.network || news.trust.issuer !== olds.trust.issuer || news.trust.subject !== olds.trust.subject;
        return moved ? { action: "replace" as const } : undefined;
      }),
      read: Effect.fn(function* ({ olds }) {
        const found = yield* find(olds.network, olds.trust.issuer, olds.trust.subject);
        return found._tag === "Some" ? { network: olds.network, issuer: found.value.issuer, subject: found.value.subject } : undefined;
      }),
      // The API replaces the rule for the same issuer and subject: one call creates and updates.
      reconcile: Effect.fn(function* ({ news }) {
        yield* api.call((client) => client.admin.trust({ payload: { network: news.network, rule: news.trust } }));
        return { network: news.network, issuer: news.trust.issuer, subject: news.trust.subject };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.admin.distrust({ query: { network: output.network, issuer: output.issuer, subject: output.subject } })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
