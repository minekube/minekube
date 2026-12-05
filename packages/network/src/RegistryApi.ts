/**
 * The registry's HTTP API, declared once: `apps/registry` serves it with `HttpApiBuilder`, `mk` calls it
 * with `HttpApiClient`, and the Rust connector and relay speak the same wire by hand
 * (`packages/connector/src/registry.rs`). The control channel (`GET /v1/connect`) is a WebSocket, which
 * `HttpApi` does not declare; the registry routes it next to this API.
 *
 * Who may call what is middleware: instances sign their requests with their key (`proofHeaders`), relays
 * and `mk` show short-lived tokens of an issuer the registry's operators name (`Operator`), never a static one.
 * A refusal is its status and the reason in plain text, which the connector and relay print as they get it.
 */
import { Context, ErrorReporter, Schema, SchemaTransformation } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "effect/http-api";
import * as LabelSelector from "./LabelSelector.ts";
import {
  Admission,
  ClaimRequest,
  Claimed,
  Instances,
  JoinRequest,
  MemberKeys,
  NetworkName,
  OpenIdConfiguration,
  Peers,
  proofHeaders,
  type RelayInfo,
  RelayInfo as RelayInfoSchema,
  Route,
  TrustRequest,
  TrustRules,
} from "./Registry.ts";

/** Sent as the reason alone, in plain text. */
const asText = <Self extends { readonly reason: string }>(error: Schema.Codec<Self, unknown> & (new(props: { readonly reason: string }) => Self)) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.toType(error),
      SchemaTransformation.transform({ decode: (reason) => new error({ reason }), encode: (refusal: Self) => refusal.reason }),
    ),
    HttpApiSchema.asText(),
  );

export class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>()("BadRequest", { reason: Schema.String }, { httpApiStatus: 400 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()("Unauthorized", { reason: Schema.String }, { httpApiStatus: 401 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()("Forbidden", { reason: Schema.String }, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()("NotFound", { reason: Schema.String }, { httpApiStatus: 404 }) {
  readonly [ErrorReporter.ignore] = true;
}

/** What the registry answers with other than success. */
export type Refusal = BadRequest | Unauthorized | Forbidden | NotFound;

const BadRequestText = asText(BadRequest);
const UnauthorizedText = asText(Unauthorized);
const ForbiddenText = asText(Forbidden);
const NotFoundText = asText(NotFound);

/** The instance whose key signed the request. */
export class Signer extends Context.Service<Signer, { readonly id: string }>()("@minekube/network/RegistryApi/Signer") {}

/** The instance whose key signed the request, its network, and the relays every instance accepts. */
export class Member extends Context.Service<Member, {
  readonly id: string;
  readonly network: string;
  readonly relays: ReadonlyArray<RelayInfo>;
}>()("@minekube/network/RegistryApi/Member") {}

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

/** `mk` and whoever runs the registry: a token an `Operator` with the role `admin` covers. */
export class AdminToken extends HttpApiMiddleware.Service<AdminToken>()("AdminToken", {
  security: { bearer: HttpApiSecurity.bearer },
  error: UnauthorizedText,
}) {}

/**
 * Requests the schemas refuse: a malformed query or body is a 400 with the reason, a path naming no
 * network a 404, as for any path the registry does not serve.
 */
export class Refusals extends HttpApiMiddleware.Service<Refusals>()("Refusals", { error: [BadRequestText, NotFoundText] }) {}

const selector = { selector: Schema.optionalKey(LabelSelector.FromString) };

/** For instances, within their own network. */
export class InstanceApi extends HttpApiGroup.make("instance")
  /** The online instances of the caller's network the selector picks; every one without a selector. */
  .add(HttpApiEndpoint.get("select", "/v1/select", { query: selector, success: Instances }))
  /** Who may open player streams to the caller. */
  .add(HttpApiEndpoint.get("peers", "/v1/peers", { success: Peers }))
  .middleware(NetworkMember) {}

/** An instance shows a token another issuer gave it, and a trust rule of the network lets its key in. */
export class JoinApi extends HttpApiGroup.make("join")
  .add(HttpApiEndpoint.post("join", "/v1/joins", { payload: JoinRequest, success: Claimed, error: ForbiddenText }))
  .middleware(SignedByInstance) {}

/** For relays. */
export class RelayApi extends HttpApiGroup.make("relay")
  /** The network a host names (or `default`, for hosts under no network) and its entry instances. */
  .add(HttpApiEndpoint.get("route", "/v1/route", {
    query: { host: Schema.String, default: Schema.optionalKey(NetworkName) },
    success: Route,
    error: NotFoundText,
  }))
  /** A relay announcing itself, so instances accept its streams. */
  .add(HttpApiEndpoint.post("announce", "/v1/relays", { payload: RelayInfoSchema, success: HttpApiSchema.NoContent }))
  .middleware(RelayToken) {}

const network = { network: NetworkName };

/** For `mk`. */
export class AdminApi extends HttpApiGroup.make("admin")
  /** Puts the instance waiting with `code` into `network`. */
  .add(HttpApiEndpoint.post("claim", "/v1/claims", { payload: ClaimRequest, success: Claimed, error: NotFoundText }))
  /** Puts a key into a network without a code (`mk server --network`). */
  .add(HttpApiEndpoint.post("admit", "/v1/admissions", { payload: Admission, success: Claimed }))
  /** Every instance of a network, online or not. */
  .add(HttpApiEndpoint.get("instances", "/v1/instances", { query: { ...network, ...selector }, success: Instances }))
  /** Adds a trust rule, replacing the one for the same issuer and subject. */
  .add(HttpApiEndpoint.post("trust", "/v1/trust", { payload: TrustRequest, success: HttpApiSchema.NoContent }))
  .add(HttpApiEndpoint.get("rules", "/v1/trust", { query: network, success: TrustRules }))
  .add(HttpApiEndpoint.delete("distrust", "/v1/trust", {
    query: { ...network, issuer: Schema.String, subject: Schema.String },
    success: HttpApiSchema.NoContent,
    error: NotFoundText,
  }))
  .middleware(AdminToken) {}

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

export class RegistryApi extends HttpApi.make("registry")
  .add(InstanceApi, JoinApi, RelayApi, AdminApi, IssuerApi)
  .middleware(Refusals) {}
