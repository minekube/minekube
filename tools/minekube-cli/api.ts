import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { MessageLog } from "effect/ui";

/**
 * The Minekube daemon's API (`mk daemon`): Minecraft clients with the Minekube client runtime, the
 * bundles they run, and what happens in them, as Server-Sent Events. `mk client` and the player-view
 * tests use it through `HttpApiClient`; anything else through the OpenAPI document at `/openapi.json`.
 */

/** A player name, which is also the client's directory: 3 to 16 letters, digits or underscores. */
export const ClientName = Schema.String.check(Schema.isPattern(/^\w{3,16}$/));
/** A bundle id, which is also its file name: lowercase letters, digits and dashes. */
export const BundleId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));

export const ClientState = Schema.Literals(["starting", "running", "exited", "failed"]);

export const Client = Schema.Struct({
  name: ClientName,
  /** The server it joins on start, `host:port`. */
  server: Schema.String,
  state: ClientState,
  /** The process exit code once `exited`. */
  exitCode: Schema.NullOr(Schema.Int),
  /** Why it `failed` to start. */
  message: Schema.NullOr(Schema.String),
  /** Its game directory on the daemon's machine: logs, recordings, bundles. */
  directory: Schema.String,
});
export type Client = typeof Client.Type;

export const CreateClient = Schema.Struct({
  name: ClientName,
  server: Schema.String,
  showWindow: Schema.optional(Schema.Boolean),
  /**
   * A Minecraft version to run as Mojang ships it, without Fabric and the client runtime (which is built
   * for one version), such as a protocol version a proxy must still serve. Omitted, the client is the
   * pinned version with the runtime, and runs bundles.
   */
  minecraft: Schema.optional(Schema.String),
  /** Bundles to run, by id, replacing the ones the client had. Omitted, it keeps them. None with `account`. */
  bundles: Schema.optional(Schema.Record(BundleId, Schema.String)),
  /**
   * A Microsoft account Prism Launcher has signed in on the daemon's machine, by its name or UUID, to play as instead
   * of an offline player. The daemon reads its token there and gives it to the client alone; it never crosses this API.
   * The client runs no bundles, which could read the token, and the request needs the daemon's secret (`secretHeader`).
   */
  account: Schema.optional(Schema.String),
});
export type CreateClient = typeof CreateClient.Type;

/** What happens in a client: its state, its log, and its bundles' recordings, frame by frame. */
export const ClientEvent = Schema.Union([
  Schema.TaggedStruct("State", { state: ClientState, exitCode: Schema.NullOr(Schema.Int), message: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("Log", { line: Schema.String }),
  Schema.TaggedStruct("Recorded", { bundle: Schema.String, frame: MessageLog.Wire }),
]);
export type ClientEvent = typeof ClientEvent.Type;

export class ClientNotFound extends HttpApiError.Problem<ClientNotFound>()("ClientNotFound", {
  type: "https://minekube.com/problems/client-not-found",
  status: 404,
  title: "The daemon runs no client with this name.",
}, { name: Schema.String }) {}

export class AccountNeedsSecret extends HttpApiError.Problem<AccountNeedsSecret>()("AccountNeedsSecret", {
  type: "https://minekube.com/problems/account-needs-secret",
  status: 403,
  title: "Only a request with the daemon's secret starts a client as an account.",
}, { file: Schema.String }) {}

export class RunsNoBundles extends HttpApiError.Problem<RunsNoBundles>()("RunsNoBundles", {
  type: "https://minekube.com/problems/runs-no-bundles",
  status: 409,
  title: "A client that plays as an account runs no bundles, which could read its token.",
}, { name: Schema.String }) {}

/**
 * The header with the daemon's secret, which it keeps in `daemon.secret` in the Minekube home, readable by its own
 * user alone: a request that plays as an account needs it, so no other user of the machine and no web page starts one.
 */
export const secretHeader = "minekube-daemon-secret";

export class ClientExists extends HttpApiError.Problem<ClientExists>()("ClientExists", {
  type: "https://minekube.com/problems/client-exists",
  status: 409,
  title: "A client with this name is already starting or running.",
}, { name: Schema.String }) {}

const name = { name: ClientName };

export class Clients extends HttpApiGroup.make("clients")
  .add(HttpApiEndpoint.get("list", "/clients", { success: Schema.Array(Client) }))
  .add(HttpApiEndpoint.post("create", "/clients", {
    payload: CreateClient,
    success: Client.pipe(HttpApiSchema.status(201)),
    error: [ClientExists, AccountNeedsSecret, RunsNoBundles],
  }).annotate(
    OpenApi.Description,
    `With \`account\`, the request needs the daemon's secret in the \`${secretHeader}\` header: the content of \`daemon.secret\` in the Minekube home.`,
  ))
  .add(HttpApiEndpoint.get("get", "/clients/:name", { params: name, success: Client, error: ClientNotFound }))
  .add(HttpApiEndpoint.delete("remove", "/clients/:name", { params: name, error: ClientNotFound }))
  .add(HttpApiEndpoint.get("events", "/clients/:name/events", {
    params: name,
    success: HttpApiSchema.StreamSse({ data: ClientEvent, keepAlive: "15 seconds" }),
    error: ClientNotFound,
  }))
  // The world stream a camera bundle in the client writes (`packages/view`), one JSON frame per line,
  // from its start and then as it grows.
  .add(HttpApiEndpoint.get("world", "/clients/:name/world", {
    params: name,
    success: HttpApiSchema.StreamUint8Array({ contentType: "application/x-ndjson" }),
    error: ClientNotFound,
  })) {}

export class Bundles extends HttpApiGroup.make("bundles")
  .add(HttpApiEndpoint.get("list", "/clients/:name/bundles", { params: name, success: Schema.Array(BundleId), error: ClientNotFound }))
  .add(HttpApiEndpoint.put("install", "/clients/:name/bundles/:bundle", {
    params: { ...name, bundle: BundleId },
    payload: Schema.String.pipe(HttpApiSchema.asText({ contentType: "text/javascript" })),
    error: [ClientNotFound, RunsNoBundles],
  }))
  .add(HttpApiEndpoint.delete("uninstall", "/clients/:name/bundles/:bundle", { params: { ...name, bundle: BundleId }, error: ClientNotFound })) {}

export class Api extends HttpApi.make("minekube").add(Clients, Bundles) {}
