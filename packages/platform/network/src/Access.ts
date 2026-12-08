/**
 * Who may do what on a network and on the API: the roles, the subjects that hold them, and the endpoints that read and
 * change them (`docs/network.md`, "Zugriff und Rollen"). The model is ours and fixed (`apps/platform/api/src/Access.ts`);
 * a developer only says who has which role. Every surface writes a subject the same way: `account:<uuid>`, `oidc:<rule
 * id>` (an OIDC rule of the same network, or of the API) and `servers:<network>` (that network's member servers).
 *
 * The role endpoints are `AccessApi` (a network's) and `ApiAccessApi` (the API's own, admins only); an OIDC rule says
 * which tokens match it, and a role that names the rule gives those tokens that role. Refusals are JSON with their tag,
 * as a network's routes give them.
 */
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { BadRequest, Forbidden, NotFound } from "./Errors.ts";
import { Conflict } from "./Instances.ts";
import { GrantableLabels, NetworkName, Player } from "./Registry.ts";

/**
 * What an account has on a network: `owner` (everything, and who may name owners), `admin` (owner implies it: the
 * network's access, OIDC rules, invites and claims), `deployer` (admin implies it: publish versions and deploy, change
 * routes), `join` (who may bring a server in: OIDC rules and other networks' servers), `allocator` (admin implies it:
 * ensure, set and delete the network's managed instances; the network's own servers keep the right they have) and
 * `uses` (which hosts the network chooses to run its instances: the network's half of a host's grant, which an
 * instance needs both halves of, `docs/cloud-games.md`).
 */
export const NetworkRole = Schema.Literals(["owner", "admin", "deployer", "join", "allocator", "uses"]).annotate({ identifier: "NetworkRole" });
export type NetworkRole = typeof NetworkRole.Type;

/** What a subject has on the API itself: `admin`, and `login_server` (which servers hand out login codes). */
export const ApiRole = Schema.Literals(["admin", "login_server"]).annotate({ identifier: "ApiRole" });
export type ApiRole = typeof ApiRole.Type;

/** An OIDC rule's id: a DNS label, so it reads the same in a flag, a file name and a tuple. */
export const RuleId = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$/u)).annotate({ identifier: "RuleId" });
export type RuleId = typeof RuleId.Type;

/**
 * Whom a role is given to: `account:<uuid>`, `oidc:<rule id>`, `servers:<network>` or `host:<id>` (the role `uses`).
 * What a subject may hold is the role's: the API answers 400 for a subject a role does not take.
 */
export const AccessSubject = Schema.String.check(
  Schema.isPattern(/^(account:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|oidc:[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?|servers:[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?|host:[a-z0-9]([-a-z0-9._:]{0,126}[a-z0-9])?)$/u),
).annotate({ identifier: "AccessSubject" });
export type AccessSubject = typeof AccessSubject.Type;

/** A role of a network or of the API: which of them a request may name depends on whose access it is. */
export const Role = Schema.Literals(["owner", "admin", "deployer", "join", "allocator", "uses", "login_server"]).annotate({ identifier: "AccessRole" });
export type Role = typeof Role.Type;

/** One role given to one subject: a tuple as the API shows it. */
export const Grant = Schema.Struct({ role: Role, subject: AccessSubject }).annotate({ identifier: "AccessGrant" });
export type Grant = typeof Grant.Type;

/** The most role tuples one network holds: its owner, admins, deployers, joiners, allocators and hosts it uses together, 1000. */
export const maxGrants = 1000;

/** The most OIDC rules one network, or the API, holds. */
export const maxOidcRules = 100;

/** A network's role tuples, sorted by role and subject, with the most it holds. */
export const Access = Schema.Struct({ grants: Schema.Array(Grant), max: Schema.Int }).annotate({ identifier: "Access" });
export type Access = typeof Access.Type;

/** What to give and what to take back; a tuple that is there is not given again, one that is gone is not taken again. */
export const AccessChange = Schema.Struct({
  adds: Schema.optionalKey(Schema.Array(Grant)),
  removes: Schema.optionalKey(Schema.Array(Grant)),
}).annotate({ identifier: "AccessChange" });
export type AccessChange = typeof AccessChange.Type;

/** What a change did: the tuples that were new and the tuples that were gone. A change that does nothing is two empty lists. */
export const AccessChanged = Schema.Struct({ added: Schema.Array(Grant), removed: Schema.Array(Grant) }).annotate({ identifier: "AccessChanged" });
export type AccessChanged = typeof AccessChanged.Type;

/** Whether `subject` has `role`, with what implies it (an owner is an admin). For debugging. */
export const AccessChecked = Schema.Struct({ allowed: Schema.Boolean }).annotate({ identifier: "AccessChecked" });
export type AccessChecked = typeof AccessChecked.Type;

/** An issuer's public key set, as `jwks.json` of an OpenID issuer has it. */
export const Jwks = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Json)) }).annotate({ identifier: "Jwks" });

const base = {
  /** The issuer's tokens the rule takes, exactly as their `iss` claim says. */
  issuer: Schema.String.check(Schema.isMinLength(1)),
  /** The audience the tokens are made for (`aud` claim). */
  audience: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** The issuer's public key set, for an issuer the API cannot reach; otherwise it reads it through the issuer's OpenID discovery. */
  jwks: Schema.optionalKey(Jwks),
  /** Labels the registry gives each server that joins by this rule (`join`), over its own. */
  labels: Schema.optionalKey(GrantableLabels),
};

/** The audience of an OIDC rule that names none: what a token for Minekube says. */
export const defaultAudience = "minekube";

/**
 * The audience of the tokens a server shows the API as a login server. The connector refuses a token for the API itself
 * and for `minekube` (the connector's own calls are signed by the connector, never with these), so a login server's
 * is its own: the API takes a member server's token for it, and `api#login_server` says which servers may.
 */
export const loginAudience = "minekube-login";

/**
 * An OIDC rule: the tokens of an issuer for an audience whose `sub` is `subject`, or starts with `subjectPrefix`. A role
 * given to `oidc:<id>` is held by whoever shows a token the rule takes, for that one request: CI without a static token.
 */
export const OidcRule = Schema.Union([
  Schema.Struct({ ...base, subject: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ ...base, subjectPrefix: Schema.String.check(Schema.isMinLength(1)) }),
]).annotate({ identifier: "OidcRule" });
export type OidcRule = typeof OidcRule.Type;

/** An OIDC rule with its id, as the API lists them. */
export const OidcRuleEntry = Schema.Struct({ id: RuleId, rule: OidcRule }).annotate({ identifier: "OidcRuleEntry" });
export type OidcRuleEntry = typeof OidcRuleEntry.Type;

const network = { network: NetworkName };
const at = { network: NetworkName, id: RuleId };

/** For a network's owner and admins (`admin`), and for what the API's admins may do on any network. */
export class AccessApi extends HttpApiGroup.make("access")
  /** The network's role tuples. */
  .add(HttpApiEndpoint.get("list", "/v1/networks/:network/access", {
    params: network,
    success: Access,
    error: [NotFound, Forbidden],
  }))
  /**
   * Gives and takes back roles in one step, idempotent: answers the tuples that changed. 400 for a subject a role does not
   * take or one whose OIDC rule is not there, 409 `Conflict` for a change that would leave the network without an owner or
   * past `maxGrants`. Taking back a `join` of a rule or of a network's servers takes the servers it let in out with it.
   */
  .add(HttpApiEndpoint.patch("change", "/v1/networks/:network/access", {
    params: network,
    payload: AccessChange,
    success: AccessChanged,
    error: [BadRequest, Conflict, NotFound, Forbidden],
  }))
  /** Whether a subject has a role on the network. */
  .add(HttpApiEndpoint.get("check", "/v1/networks/:network/access/check", {
    params: network,
    query: { role: Role, subject: AccessSubject },
    success: AccessChecked,
    error: [BadRequest, NotFound, Forbidden],
  }))
  /** The network's OIDC rules. */
  .add(HttpApiEndpoint.get("rules", "/v1/networks/:network/oidc-rules", {
    params: network,
    success: Schema.Array(OidcRuleEntry),
    error: [NotFound, Forbidden],
  }))
  /** One OIDC rule. */
  .add(HttpApiEndpoint.get("rule", "/v1/networks/:network/oidc-rules/:id", {
    params: at,
    success: OidcRule,
    error: [NotFound, Forbidden],
  }))
  /** Makes or replaces an OIDC rule. 400 for an issuer or a subject the API refuses (`Identity.invalidRule`). */
  .add(HttpApiEndpoint.put("setRule", "/v1/networks/:network/oidc-rules/:id", {
    params: at,
    payload: OidcRule,
    success: HttpApiSchema.NoContent,
    error: [BadRequest, Conflict, NotFound, Forbidden],
  }))
  /** Removes an OIDC rule, every role tuple that names it, and the servers it let in. */
  .add(HttpApiEndpoint.delete("removeRule", "/v1/networks/:network/oidc-rules/:id", {
    params: at,
    success: HttpApiSchema.NoContent,
    error: [NotFound, Forbidden],
  })) {}

/** The API's own roles and OIDC rules, for the API's admins. */
export class ApiAccessApi extends HttpApiGroup.make("apiAccess")
  .add(HttpApiEndpoint.get("list", "/v1/access", { success: Access, error: Forbidden }))
  .add(HttpApiEndpoint.patch("change", "/v1/access", {
    payload: AccessChange,
    success: AccessChanged,
    error: [BadRequest, Conflict, Forbidden],
  }))
  .add(HttpApiEndpoint.get("check", "/v1/access/check", {
    query: { role: Role, subject: AccessSubject },
    success: AccessChecked,
    error: [BadRequest, Forbidden],
  }))
  .add(HttpApiEndpoint.get("rules", "/v1/oidc-rules", { success: Schema.Array(OidcRuleEntry), error: Forbidden }))
  .add(HttpApiEndpoint.get("rule", "/v1/oidc-rules/:id", { params: { id: RuleId }, success: OidcRule, error: [NotFound, Forbidden] }))
  .add(HttpApiEndpoint.put("setRule", "/v1/oidc-rules/:id", {
    params: { id: RuleId },
    payload: OidcRule,
    success: HttpApiSchema.NoContent,
    error: [BadRequest, Conflict, Forbidden],
  }))
  .add(HttpApiEndpoint.delete("removeRule", "/v1/oidc-rules/:id", { params: { id: RuleId }, success: HttpApiSchema.NoContent, error: [NotFound, Forbidden] })) {}

/** For anyone signed in: the account of a Minecraft name, as Minekube knows it (it logged in once). 404 for one it does not know. */
export class PlayersApi extends HttpApiGroup.make("players")
  .add(HttpApiEndpoint.get("player", "/v1/players/:name", {
    params: { name: Player.fields.name },
    success: Player,
    error: [NotFound, Forbidden],
  })) {}
