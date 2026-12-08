/**
 * An OIDC rule: which tokens of an issuer count as one subject (`Minekube.Oidc`). A role given to its `subject`
 * (`oidc:<id>`, `Minekube.Access`) is held by whoever shows such a token, for that one request, so a CI job or a cluster's
 * service account holds a role without a static token. The tokens are those of `issuer` for `audience` whose `sub` is
 * `subject`, or starts with `subjectPrefix` (`PUT /v1/networks/:network/oidc-rules/:id`, `PUT /v1/oidc-rules/:id`
 * without `network`).
 *
 * ```ts
 * const ci = yield* Minekube.Oidc("ci", { network: "play", issuer: "https://token.actions.githubusercontent.com", subject: "repo:acme/play:ref:refs/heads/main" });
 * yield* Minekube.Access("Deployers", { network: "play", role: "deployer", subjects: [ci.subject] });
 * ```
 *
 * The rule's id is the resource's id in lowercase, as a DNS label of at most 32 characters. A rule that covers other
 * tokens than before lets go the servers it let in (a `join` of it), as the API does for any change of a rule.
 * Removing the resource removes the rule, every role that names it and the servers it let in.
 */
import { type AccessSubject, type Jwks, type OidcRule, RuleId } from "@minekube/network/Access";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Schema, String } from "effect";
import { type ApiFailed, MinekubeApi } from "./Api.ts";

interface Rule {
  /** The network the rule is of; without it, the API's own. */
  readonly network?: string;
  /** The issuer's tokens it takes, exactly as their `iss` claim says. */
  readonly issuer: string;
  /** The audience the tokens are made for. Defaults to `minekube`. */
  readonly audience?: string;
  /** The issuer's public key set, for an issuer the API cannot reach. Otherwise it reads it through the issuer's OpenID discovery. */
  readonly jwks?: typeof Jwks.Type;
  /** Labels the registry gives each server that joins by this rule, over its own. */
  readonly labels?: Readonly<Record<string, string>>;
}

export type OidcProps = Rule & ({ readonly subject: string; readonly subjectPrefix?: never } | { readonly subjectPrefix: string; readonly subject?: never });

export interface OidcAttributes {
  readonly network?: string;
  /** The rule's id at the API. */
  readonly id: string;
  /** What a role is given to: `oidc:<id>`. */
  readonly subject: AccessSubject;
}

export interface Oidc extends Resource<"Minekube.Oidc", OidcProps, OidcAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Oidc = Resource<Oidc>("Minekube.Oidc");

/** The id the stack's resource id gives, which the API takes as a rule id. */
const ruleId = (id: string) => {
  const slug = String.replaceAll(/^-+|-+$/gu, "")(String.replaceAll(/[^a-z0-9]+/gu, "-")(String.toLowerCase(id)));
  return Schema.decodeEffect(RuleId)(slug).pipe(
    Effect.mapError(() => ApiRuleId.make({ reason: `${id} makes no rule id (${slug}): lowercase letters, digits and -, at most 32 characters` })),
  );
};

export class ApiRuleId extends Schema.TaggedError<ApiRuleId, { readonly brand: unique symbol }>()("ApiRuleId", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The rule as the API takes it: the scope is the path's. */
const bodyOf = ({ network: _network, ...rule }: OidcProps): OidcRule => rule;

export const OidcProvider =
  Provider.effect(Oidc, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    return {
      stables: ["network"],
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        // Another scope is another rule; the rest the API replaces in place.
        return news.network === olds.network ? undefined : { action: "replace" as const };
      }),
      reconcile: Effect.fn(function* ({ id, news }) {
        const rule = yield* ruleId(id);
        const payload = bodyOf(news);
        yield* api.call((client) =>
          news.network === undefined
            ? client.apiAccess.setRule({ params: { id: rule }, payload })
            : client.access.setRule({ params: { network: news.network, id: rule }, payload }));
        return { ...(news.network === undefined ? {} : { network: news.network }), id: rule, subject: `oidc:${rule}` as const };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) =>
          output.network === undefined
            ? client.apiAccess.removeRule({ params: { id: output.id } })
            : client.access.removeRule({ params: { network: output.network, id: output.id } })).pipe(
          Effect.catchIf((error: ApiFailed) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
