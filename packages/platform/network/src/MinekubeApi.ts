/**
 * The Minekube API, declared once: one HTTP API for every network (`api.minekube.com` as Minekube runs it, the
 * local one `mk api` starts, or a self-hosted one). `apps/platform/api` serves it with `HttpApiBuilder`, `mk` calls it with
 * `HttpApiClient`, and the Rust connector and relay speak the same wire by hand (`packages/connect/connector/src/api.rs`).
 * The control channel (`GET /v1/connect`) is a WebSocket, which `HttpApi` does not declare; the API routes it next
 * to this one.
 *
 * Who may call what is middleware: instances sign their requests with their key (`proofHeaders`), relays
 * and `mk` show short-lived tokens of an issuer the API's operators name (`Operator`), never a static one, hosts show
 * short-lived tokens of their own key (`Hosts.ts`), and a signed-in account shows its session's access token, which
 * runs out within the hour.
 * A refusal is its status and the reason in plain text, which the connector and relay print as they get it.
 */
import { Context, type Redacted, Schema, SchemaTransformation } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "effect/http-api";
import { BadRequestText, Forbidden, ForbiddenText, NotFoundText, TooManyRequests, TooManyRequestsText, UnauthorizedText } from "./Errors.ts";
import { AccessApi, ApiAccessApi, PlayersApi } from "./Access.ts";
import { HostEnrollApi, HostSelfApi, HostsApi } from "./Hosts.ts";
import { GrantApi, HostApi, InstancesApi } from "./Instances.ts";
import * as LabelSelector from "./LabelSelector.ts";
import {
  Admission,
  Assignment,
  BundleDigest,
  ClaimRequest,
  Claimed,
  InstanceList,
  Invite,
  InviteRequest,
  JoinRequest,
  LoginCode,
  LoginHub,
  MemberKeys,
  NetworkName,
  NetworkRequest,
  OpenIdConfiguration,
  CreatedNetwork,
  Peers,
  Player,
  PlayerNetworks,
  proofHeaders,
  PublishRequest,
  type RelayInfo,
  RelayInfo as RelayInfoSchema,
  RefreshRequest,
  Revision,
  RevisionRef,
  Revisions,
  RollbackRequest,
  Route,
  Session,
  SessionRequest,
} from "./Registry.ts";
import { RoutesApi } from "./Routes.ts";

export {
  asText,
  BadRequest,
  BadRequestText,
  Forbidden,
  ForbiddenText,
  NotFound,
  NotFoundText,
  type Refusal,
  TooManyRequests,
  Unauthorized,
  UnauthorizedText,
} from "./Errors.ts";

/** The instance whose key signed the request. */
export class Signer extends Context.Service<Signer, { readonly id: string }>()("@minekube/network/MinekubeApi/Signer") {}

/** The instance whose key signed the request, its network, and the relays every instance accepts. */
export class Member extends Context.Service<Member, {
  readonly id: string;
  readonly network: string;
  readonly relays: ReadonlyArray<RelayInfo>;
}>()("@minekube/network/MinekubeApi/Member") {}

/**
 * A fresh signature by an instance key: `proofHeaders.signature` is the credential, checked against the id
 * and time in the other two headers. Refused with 401.
 */
const proof = HttpApiSecurity.apiKey({ in: "header", key: proofHeaders.signature });

export class SignedByInstance extends HttpApiMiddleware.Service<SignedByInstance, { provides: Signer }>()("SignedByInstance", {
  security: { proof },
  error: UnauthorizedText,
}) {}

/** Signed by an instance that belongs to a network: 401 without a valid signature, 403 without a network. */
export class NetworkMember extends HttpApiMiddleware.Service<NetworkMember, { provides: Member }>()("NetworkMember", {
  security: { proof },
  error: [UnauthorizedText, ForbiddenText],
}) {}

/** Minekube's relays: a token an `Operator` with the role `relay` covers. */
export class RelayToken extends HttpApiMiddleware.Service<RelayToken>()("RelayToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/**
 * Who manages: an operator the deployment names (`admin`, a token of an issuer in `MINEKUBE_OPERATORS`, who may do
 * anything until the API's admins are tuples), a signed-in account, or a token of another issuer, which the roles that
 * name an OIDC rule decide (`Access.ts`). What each may do at a network is a role of the network or of the API; the
 * API asks the permission engine (`apps/platform/api/src/Access.ts`), never a handler's own idea of an owner.
 */
export type Managing =
  | { readonly _tag: "Operator" }
  | { readonly _tag: "Account"; readonly player: Player }
  | { readonly _tag: "Token"; readonly credential: Redacted.Redacted<string> };

export class Manager extends Context.Service<Manager, Managing>()("@minekube/network/MinekubeApi/Manager") {}

/**
 * `mk` as an operator, a signed-in account or a token of an OIDC issuer: 401 without a credential. Which networks the
 * caller reaches is the roles' (`Access.ts`): 404 when the network does not exist (create it with `mk network create`),
 * else 403.
 */
export class AdminToken extends HttpApiMiddleware.Service<AdminToken, { provides: Manager }>()("AdminToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/** The login server of a request: the instance whose token the API checked (its key id). */
export class LoginServer extends Context.Service<LoginServer, { readonly subject: string }>()("@minekube/network/MinekubeApi/LoginServer") {}

/**
 * Minekube's login servers: a token of a member server of a network (its instance key signs it, the audience is the login
 * audience), which the role `api#login_server` lets hand out login codes (`servers:<network>`). Refused with 401.
 */
export class LoginToken extends HttpApiMiddleware.Service<LoginToken, { provides: LoginServer }>()("LoginToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/** The signed-in account of a request, and its session. */
export class Account extends Context.Service<Account, { readonly player: Player; readonly session: string }>()("@minekube/network/MinekubeApi/Account") {}

/**
 * Who asks for a network's instances: whoever manages (`Managing`, which `allowed` checks for the `allocator` role), or an
 * instance of a network, by its signature (which may ask only for its own network's).
 */
export class Caller extends Context.Service<
  Caller,
  Managing | { readonly _tag: "Member"; readonly id: string; readonly network: string }
>()("@minekube/network/MinekubeApi/Caller") {}

/**
 * The instance endpoints: an instance signed by its key (`proofHeaders`), as a member of the network it asks about (a
 * bundle, through its connector), or `mk` with a bearer token, as an admin or the network's owner. 401 without either,
 * 403 (JSON, `Forbidden`) for another network, 429 (`TooManyRequests`, with `Retry-After`) for a caller that asks too
 * often. It reads the credential itself rather than trying security schemes in turn, so a refusal is the one for the
 * credential the request shows.
 */
export class MemberOrOwner extends HttpApiMiddleware.Service<MemberOrOwner, { provides: Caller }>()("MemberOrOwner", {
  error: [UnauthorizedText, Forbidden, TooManyRequests],
}) {}

/** The host whose token the request shows: its id is the token's subject. */
export class Host extends Context.Service<Host, { readonly id: string }>()("@minekube/network/MinekubeApi/Host") {}

/** A host that runs managed instances: a token its own key signed (`Hosts.ts`). Refused with 401. */
export class HostToken extends HttpApiMiddleware.Service<HostToken, { provides: Host }>()("HostToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/** A session's access token (`mk login`). Refused with 401. */
export class AccountToken extends HttpApiMiddleware.Service<AccountToken, { provides: Account }>()("AccountToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/**
 * Requests the schemas refuse: a malformed query or body is a 400 with the reason, a path naming no
 * network a 404, as for any path the API does not serve.
 */
export class Refusals extends HttpApiMiddleware.Service<Refusals>()("Refusals", { error: [BadRequestText, NotFoundText] }) {}

const selector = { selector: Schema.optionalKey(LabelSelector.FromString) };

/** For instances, within their own network. */
export class InstanceApi extends HttpApiGroup.make("instance")
  /** The online instances of the caller's network the selector picks; every one without a selector. */
  .add(HttpApiEndpoint.get("select", "/v1/select", { query: selector, success: InstanceList }))
  /** Who may open player streams to the caller. */
  .add(HttpApiEndpoint.get("peers", "/v1/peers", { success: Peers }))
  /** A bundle of a revision assigned in the caller's network, by its digest (`Bundles` on the control channel). */
  .add(HttpApiEndpoint.get("bundle", "/v1/bundles/:digest", {
    params: { digest: BundleDigest },
    success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/javascript" })),
    error: NotFoundText,
  }))
  .middleware(NetworkMember) {}

/**
 * An instance shows a token to join a network: an invite, a token another issuer gave it that an OIDC rule with a join role covers, or
 * a managed instance's enrollment token (`mke_`): tokens that let nobody in are counted per address (429 past the
 * limit), a member's restart with its spent token is not.
 */
export class JoinApi extends HttpApiGroup.make("join")
  .add(HttpApiEndpoint.post("join", "/v1/joins", { payload: JoinRequest, success: Claimed, error: [ForbiddenText, TooManyRequestsText] }))
  .middleware(SignedByInstance) {}

/** `true` or `false` in a query. */
const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, SchemaTransformation.transform({ decode: (text) => text === "true", encode: (value) => (value ? "true" : "false") })),
);

/** For relays. */
export class RelayApi extends HttpApiGroup.make("relay")
  /**
   * The network a host names (or `default`, for hosts under no network) and its entry instances; for
   * `<instance>.<network>.<domain>`, that managed instance. With `wake`, for a login that found no instance to go to,
   * a stopped instance it routes to wakes, and the route says `starting` until it is Ready.
   */
  .add(HttpApiEndpoint.get("route", "/v1/route", {
    query: { host: Schema.String, default: Schema.optionalKey(NetworkName), wake: Schema.optionalKey(BooleanFromString) },
    success: Route,
    error: NotFoundText,
  }))
  /** A relay announcing itself, so instances accept its streams. */
  .add(HttpApiEndpoint.post("announce", "/v1/relays", { payload: RelayInfoSchema, success: HttpApiSchema.NoContent }))
  .middleware(RelayToken) {}

const network = { network: NetworkName };

/** For `mk`, with the roles of the network (`Access.ts`): `admin` for claims and invites, `deployer` for revisions. */
export class AdminApi extends HttpApiGroup.make("admin")
  /** Puts the instance waiting with `code` into `network`. */
  .add(HttpApiEndpoint.post("claim", "/v1/claims", { payload: ClaimRequest, success: Claimed, error: [NotFoundText, ForbiddenText] }))
  /** Puts a key into a network without a code (`mk server --network`): the API's admins only, as a key alone is public. */
  .add(HttpApiEndpoint.post("admit", "/v1/admissions", { payload: Admission, success: Claimed, error: ForbiddenText }))
  /** Stores new bundles as a revision, and assigns them or an earlier revision to a selector of the network (`mk deploy`). */
  .add(HttpApiEndpoint.post("publish", "/v1/revisions", { payload: PublishRequest, success: Revision, error: [BadRequestText, NotFoundText, ForbiddenText] }))
  .add(HttpApiEndpoint.get("revisions", "/v1/revisions", { query: network, success: Revisions, error: ForbiddenText }))
  /** The one revision of the network whose id starts with `revision`, however old (`mk versions deploy`, `mk rollback`). */
  .add(HttpApiEndpoint.get("revision", "/v1/revisions/:revision", {
    params: { revision: RevisionRef },
    query: network,
    success: Revision,
    error: [BadRequestText, NotFoundText, ForbiddenText],
  }))
  /** Points a selector back at the revision it ran before, or the one named (`mk rollback`). */
  .add(HttpApiEndpoint.post("rollback", "/v1/rollbacks", { payload: RollbackRequest, success: Revision, error: [BadRequestText, NotFoundText, ForbiddenText] }))
  /** Ends a selector's assignment (`mk undeploy`): the instances it picked keep what other assignments give them. */
  .add(HttpApiEndpoint.delete("unpublish", "/v1/revisions", {
    // The selector as it was published; empty for every instance.
    query: { ...network, selector: Schema.String },
    success: Assignment,
    error: [BadRequestText, NotFoundText, ForbiddenText],
  }))
  /** A one-time token that lets one server into the network (`mk network invite`). */
  .add(HttpApiEndpoint.post("invite", "/v1/invites", { payload: InviteRequest, success: Invite, error: ForbiddenText }))
  .middleware(AdminToken) {}

/** For Minekube's login servers, about a player Mojang just authenticated there. */
export class LoginApi extends HttpApiGroup.make("login")
  /**
   * A one-time code for `mk login`. Never for an admin of the API (403): a login server vouches for players, and whoever
   * deploys to it must not become an admin by it. An admin signs in with a token of an OIDC rule (MINEKUBE_API_TOKEN).
   */
  .add(HttpApiEndpoint.post("login", "/v1/logins", { payload: Player, success: LoginCode, error: Forbidden }))
  /**
   * Whether the player linked their account, and their networks, to show them where to play. Limited per player of
   * each login server, and for each login server in all.
   */
  .add(HttpApiEndpoint.get("player", "/v1/logins/:player", {
    params: { player: Player.fields.id },
    success: PlayerNetworks,
    error: TooManyRequests,
  }))
  .middleware(LoginToken) {}

/** For anyone with a login code or a refresh token. */
export class SessionApi extends HttpApiGroup.make("session")
  /** Redeems a login code, once. */
  .add(HttpApiEndpoint.post("start", "/v1/sessions", { payload: SessionRequest, success: Session, error: UnauthorizedText }))
  /** The next token pair; a refresh token used twice ends its session. */
  .add(HttpApiEndpoint.post("refresh", "/v1/sessions/refresh", { payload: RefreshRequest, success: Session, error: UnauthorizedText }))
  /** Where players get a login code, for `mk login` to say. */
  .add(HttpApiEndpoint.get("hub", "/v1/sessions/hub", { success: LoginHub })) {}

/** For a signed-in account. */
export class AccountApi extends HttpApiGroup.make("account")
  .add(HttpApiEndpoint.get("me", "/v1/account", { success: Player }))
  /** Makes a network the account owns. 403 for a name someone has or Minekube keeps. */
  .add(HttpApiEndpoint.post("create", "/v1/networks", { payload: NetworkRequest, success: CreatedNetwork, error: ForbiddenText }))
  /** The networks the account owns. */
  .add(HttpApiEndpoint.get("networks", "/v1/networks", { success: Schema.Array(NetworkName) }))
  /** Ends the session of the request's token (`mk logout`). */
  .add(HttpApiEndpoint.delete("logout", "/v1/sessions/current", { success: HttpApiSchema.NoContent }))
  .middleware(AccountToken) {}

/** Caches for `seconds`, in the `cache-control` header. */
const cachedFor = (seconds: number) => ({
  headers: { "cache-control": Schema.optionalKey(Schema.String) },
  encode: <A>(body: A) => ({ body, headers: { "cache-control": `max-age=${seconds}` } }),
  decode: <A>({ body }: { readonly body: A }) => body,
});

const Discovery = OpenIdConfiguration.pipe(
  HttpApiSchema.encodeToWithHeaders({ body: OpenIdConfiguration, headers: cachedFor(3600).headers }, cachedFor(3600)),
);
const Jwks = MemberKeys.pipe(HttpApiSchema.encodeToWithHeaders({ body: MemberKeys, headers: cachedFor(60).headers }, cachedFor(60)));

/** Each network as an OpenID issuer, for anyone. */
export class IssuerApi extends HttpApiGroup.make("issuer")
  .add(HttpApiEndpoint.get("discovery", "/n/:network/.well-known/openid-configuration", {
    params: network,
    success: Discovery,
  }))
  .add(HttpApiEndpoint.get("jwks", "/n/:network/jwks", { params: network, success: Jwks })) {}

export class MinekubeApi extends HttpApi.make("minekube")
  .add(InstanceApi, JoinApi, RelayApi, AdminApi, IssuerApi, LoginApi, SessionApi, AccountApi, HostEnrollApi)
  .add(
    InstancesApi.middleware(MemberOrOwner),
    HostApi.middleware(HostToken),
    HostSelfApi.middleware(HostToken),
    HostsApi.middleware(AdminToken),
    GrantApi.middleware(AdminToken),
    RoutesApi.middleware(AdminToken),
    AccessApi.middleware(AdminToken),
    ApiAccessApi.middleware(AdminToken),
    PlayersApi.middleware(AdminToken),
  )
  .middleware(Refusals) {}
