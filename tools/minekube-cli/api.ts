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

/** What the runtime of the slot's dev server profiles: its JFR recording and its JS sampler. */
export const ProfileStatus = Schema.Struct({
  /** The JFR recording, a ring of the last minutes, while one runs. */
  recording: Schema.NullOr(Schema.Struct({
    configuration: Schema.String,
    since: Schema.String,
    maxAgeSeconds: Schema.Int,
    maxSize: Schema.Finite,
    /** Whether the runtime started it with the server (`profile.ring`, `mk server --profile`): a ring that a stop leaves running. */
    boot: Schema.Boolean,
  })),
  /** The sampler of the bundles' JS, while it collects. */
  sampler: Schema.NullOr(Schema.Struct({ since: Schema.String, periodMillis: Schema.Int })),
  /** The revision each bundle runs now, by id: the profile's frames are of these. */
  bundles: Schema.Record(Schema.String, Schema.String),
  /** The smallest step of the thread CPU clock, null where the JVM has none. A resolution over 1 ms (under gVisor) says nothing of a call's CPU time. */
  cpuClockResolutionNanos: Schema.NullOr(Schema.Finite),
});
export type ProfileStatus = typeof ProfileStatus.Type;

/** What to start: the JFR recording and the JS sampler, both by default. */
export const StartProfile = Schema.Struct({
  jfr: Schema.optional(Schema.Boolean),
  js: Schema.optional(Schema.Boolean),
  /** The JFR configuration: `default`, cheap enough to leave on, or `profile`, with more samples. */
  settings: Schema.optional(Schema.Literals(["default", "profile"])),
  /** How often the sampler looks at the JS stacks, in milliseconds. 10 by default. */
  periodMillis: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
});
export type StartProfile = typeof StartProfile.Type;

export const ProfileId = Schema.String.check(Schema.isPattern(/^[0-9]{8}-[0-9]{6}(-\d+)?$/));
/** A file of a profile: `recording.jfr` (JDK Mission Control, IntelliJ, `jfr print`), `js.cpuprofile` (Chrome DevTools, speedscope, VS Code) or `bundles.json`. */
export const ProfileFileName = Schema.Literals(["recording.jfr", "js.cpuprofile", "bundles.json"]);

/** A profile the daemon saved: what a stop or a snapshot gave, in a directory of its own. */
export const SavedProfile = Schema.Struct({
  id: ProfileId,
  /** Its directory on the daemon's machine. */
  directory: Schema.String,
  /** The revision of each bundle its frames are of. */
  bundles: Schema.Record(Schema.String, Schema.String),
  files: Schema.Array(Schema.Struct({ name: ProfileFileName, bytes: Schema.Int })),
});
export type SavedProfile = typeof SavedProfile.Type;

export class NoDevServer extends HttpApiError.Problem<NoDevServer>()("NoDevServer", {
  type: "https://minekube.com/problems/no-dev-server",
  status: 404,
  title: "No dev server of this slot answers the profiler: start it with mk server or mk dev.",
}, { reason: Schema.String }) {}

export class ProfilerRefused extends HttpApiError.Problem<ProfilerRefused>()("ProfilerRefused", {
  type: "https://minekube.com/problems/profiler-refused",
  status: 409,
  title: "The dev server's runtime refused the request.",
}, { reason: Schema.String }) {}

export class ProfileNotFound extends HttpApiError.Problem<ProfileNotFound>()("ProfileNotFound", {
  type: "https://minekube.com/problems/profile-not-found",
  status: 404,
  title: "The daemon saved no profile with this id.",
}, { id: Schema.String }) {}

export class ProfileNeedsSecret extends HttpApiError.Problem<ProfileNeedsSecret>()("ProfileNeedsSecret", {
  type: "https://minekube.com/problems/profile-needs-secret",
  status: 403,
  title: "Only a request with the daemon's secret reaches the dev server's profiler.",
}, { file: Schema.String }) {}

const profileId = { id: ProfileId };

/**
 * The profiler of the slot's dev server (`mk server`, `mk dev`): the daemon reaches its runtime's loopback endpoint
 * with the token only the user's own processes hold, so every request here needs the daemon's secret
 * (`secretHeader`). `mk profile` calls these and nothing else.
 */
export class Profiles extends HttpApiGroup.make("profiles")
  .add(HttpApiEndpoint.get("status", "/profile", { success: ProfileStatus, error: [NoDevServer, ProfilerRefused, ProfileNeedsSecret] }))
  .add(HttpApiEndpoint.post("start", "/profile/start", {
    payload: StartProfile,
    success: ProfileStatus,
    error: [NoDevServer, ProfilerRefused, ProfileNeedsSecret],
  }))
  .add(HttpApiEndpoint.post("stop", "/profile/stop", { success: SavedProfile, error: [NoDevServer, ProfilerRefused, ProfileNeedsSecret] })
    .annotate(OpenApi.Description, "Stops the sampler and the recording that run, saves what they hold as a profile, and returns it."))
  .add(HttpApiEndpoint.post("snapshot", "/profile/snapshot", { success: SavedProfile, error: [NoDevServer, ProfilerRefused, ProfileNeedsSecret] })
    .annotate(OpenApi.Description, "Saves what the recording holds now, the ring of its last minutes, and what the sampler has, as a profile. Both go on."))
  .add(HttpApiEndpoint.get("list", "/profile/saved", { success: Schema.Array(SavedProfile), error: ProfileNeedsSecret }))
  .add(HttpApiEndpoint.get("get", "/profile/saved/:id", { params: profileId, success: SavedProfile, error: [ProfileNotFound, ProfileNeedsSecret] }))
  .add(HttpApiEndpoint.get("file", "/profile/saved/:id/:file", {
    params: { ...profileId, file: ProfileFileName },
    success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" })),
    error: [ProfileNotFound, ProfileNeedsSecret],
  })) {}

export class Api extends HttpApi.make("minekube").add(Clients, Bundles, Profiles) {}
