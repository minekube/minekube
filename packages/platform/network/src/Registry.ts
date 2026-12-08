/**
 * A network as the registry has it, and what runs between the Minekube API (`apps/platform/api`, on Cloudflare) and the
 * connectors and relays (Rust): the records and messages of every area of the API, until each area gets a module of
 * its own. Written once here; `bun packages/platform/network/scripts/registry-schema.ts` writes the JSON Schema that
 * `connect-wire` turns into Rust types with typify. See docs/connector.md.
 */
import { Array, Record, Schema, String } from "effect";
import { dual } from "effect/Function";
import { Labels } from "./LabelSelector.ts";

/** An instance's id: its public key (ed25519), 64 hex digits. */
export const InstanceId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({ identifier: "InstanceId" });

/**
 * A network's issuer: under the API's origin, so one HTTPS origin serves every network. Its instances sign their
 * own tokens (`Instance.token`), and a backend trusts this issuer to verify them.
 */
export const issuerOf: {
  (network: string): (origin: string) => string;
  (origin: string, network: string): string;
} = dual(2, (origin: string, network: string) => `${origin}/n/${network}`);

/**
 * Whether `issuer` is a Minekube network's (`issuerOf`): an API's origin and `/n/<network>`. Its keys are its
 * members' instance keys, each with its instance id as `kid`, so a token of it is only the server whose key signed
 * it: `sub` must be that `kid`.
 */
export const isNetworkIssuer = (issuer: string) => {
  const url = URL.parse(issuer);
  return url !== null && url.search === "" && url.hash === "" && /^\/n\/[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u.test(url.pathname);
};

export const NetworkName = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u)).annotate({ identifier: "NetworkName" });

/** The prefix of the labels the registry gives (`minekube.com/platform`, `/version`, `/region`, `/instance`). */
export const systemLabelPrefix = "minekube.com/";
/** The one system label anyone may set: players may join an instance with it directly. */
export const entryLabel = "minekube.com/entry";
/** The label the registry gives a managed instance's member: the instance's name. */
export const instanceLabel = "minekube.com/instance";

/** Labels a rule, an invite or a managed instance gives: none of the registry's, except `minekube.com/entry`. */
export const GrantableLabels = Labels.check(
  Schema.makeFilter((labels: Labels) => {
    const reserved = Array.filter(Record.keys(labels), (key) => key !== entryLabel && String.startsWith(key, systemLabelPrefix));
    return reserved.length === 0 || `${Array.join(reserved, ", ")}: labels under ${systemLabelPrefix} are the registry's, except ${entryLabel}`;
  }),
).annotate({ identifier: "GrantableLabels" });

/** What an instance reports about itself. */
export const Load = Schema.Struct({
  /** Started and taking players. */
  ready: Schema.Boolean,
  players: Schema.Int,
  /** 0 when the platform has no limit. */
  maxPlayers: Schema.Int,
}).annotate({ identifier: "Load" });
export type Load = typeof Load.Type;

/** An instance as the registry knows it. */
export const Instance = Schema.Struct({
  id: InstanceId,
  /** Its own labels and the system labels the registry sets (`minekube.com/platform`, `/version`, `/region`). */
  labels: Labels,
  /** Its control channel is open, and spoke within the last 30 s. */
  online: Schema.Boolean,
  load: Load,
  /** Its home relay, as an iroh relay URL. */
  relay: Schema.optionalKey(Schema.String),
  /** Its direct addresses (`ip:port`). */
  addrs: Schema.Array(Schema.String),
}).annotate({ identifier: "Instance" });
export type Instance = typeof Instance.Type;

/**
 * Why a managed instance failed, or (`HostLost`, while `Pending`) why it waits. `EulaNotAccepted`: a Paper server on a
 * host whose operator has not accepted the Minecraft EULA for it.
 */
export const FailReason = Schema.Literals(["NeverJoined", "Unschedulable", "Unsupported", "CrashLoop", "HostLost", "EulaNotAccepted"]).annotate({ identifier: "FailReason" });
export type FailReason = typeof FailReason.Type;

/**
 * A `FailReason` as a client reads it from the API: one it knows, or any other text, so that a client older than the
 * API (`mk`, an SDK) never fails on a reason added since. The API writes only `FailReason`s.
 */
export const AnyFailReason = Schema.Union([FailReason, Schema.String]).annotate({ identifier: "AnyFailReason" });
export type AnyFailReason = typeof AnyFailReason.Type;

/**
 * Why a route leads a player nowhere and starts nothing: the instance it would wake stays asleep because the network is
 * at its quota (`OverQuota`) or has no host (`NoHost`), as waking it by hand would be refused, or the instance it leads
 * to failed (its `FailReason`, as `Unschedulable` when no host can place it).
 */
export const Unavailable = Schema.Literals(["OverQuota", "NoHost", ...FailReason.literals]).annotate({ identifier: "Unavailable" });
export type Unavailable = typeof Unavailable.Type;

/** The registry's answer to `GET /v1/route?host=…` (relays only). */
export const Route = Schema.Struct({
  network: NetworkName,
  instances: Schema.Array(Instance),
  /**
   * An instance of the entry is starting for this host (woken by this route or still on its way): the relay holds a
   * login until one takes players, instead of refusing it.
   */
  starting: Schema.optionalKey(Schema.Boolean),
  /**
   * Nothing takes players, but a stopped instance this host leads to would wake for a login: the relay asks again
   * with `wake` for a login only then, so a login that finds no instance asks the API past its cache only when that
   * may change something.
   */
  sleeping: Schema.optionalKey(Schema.Boolean),
  /** Why no instance takes players and none starts or would wake, when the API knows: the relay tells the player. */
  unavailable: Schema.optionalKey(Unavailable),
}).annotate({ identifier: "Route" });
export type Route = typeof Route.Type;

/** Who may open player streams to an instance: Minekube's relays and the instances of its network. */
export const Peers = Schema.Struct({
  relays: Schema.Array(InstanceId),
  instances: Schema.Array(InstanceId),
}).annotate({ identifier: "Peers" });
export type Peers = typeof Peers.Type;

/** A relay announcing itself (`POST /v1/relays`, with the relay token). */
export const RelayInfo = Schema.Struct({
  id: InstanceId,
  /** Its iroh relay URL. */
  url: Schema.String,
  region: Schema.String,
}).annotate({ identifier: "RelayInfo" });
export type RelayInfo = typeof RelayInfo.Type;

/** `POST /v1/claims` (as an admin): puts the instance waiting with `code` into `network`. */
export const ClaimRequest = Schema.Struct({ code: Schema.String, network: NetworkName }).annotate({ identifier: "ClaimRequest" });
export type ClaimRequest = typeof ClaimRequest.Type;

export const Claimed = Schema.Struct({ id: InstanceId, network: NetworkName }).annotate({ identifier: "Claimed" });
export type Claimed = typeof Claimed.Type;

/** Puts a key into a network without a code, for an admin (`mk server --network`). */
export const Admission = Schema.Struct({ id: InstanceId, network: NetworkName }).annotate({ identifier: "Admission" });
export type Admission = typeof Admission.Type;

// Federated joins (docs/network.md, "Jedes Netzwerk ist ein OIDC-Issuer"): a server shows the token its
// environment gave it, and a trust rule of the network lets its key in.

/**
 * A network trusts tokens of `issuer` for `audience` whose `sub` is `subject` (or starts with it, for
 * `match: "prefix"`). Without `jwks` the API finds the issuer's keys through its OpenID discovery over
 * HTTPS; with it, it uses these keys, for an issuer nobody can reach (a cluster's own service account issuer).
 */
const tokenRule = {
  issuer: Schema.String.check(Schema.isMinLength(1)),
  audience: Schema.String.check(Schema.isMinLength(1)),
  subject: Schema.String.check(Schema.isMinLength(1)),
  match: Schema.Literals(["exact", "prefix"]),
  jwks: Schema.optionalKey(Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })),
};

export const TrustRule = Schema.Struct({
  ...tokenRule,
  /**
   * `network`: the issuer is another Minekube network, `<api>/n/<network>` exactly as its API writes it,
   * whose key set lists its members. A token of it lets in only the server whose key signed it (`sub` and `kid` are
   * its instance id), and its keys come from that API, never with the rule, so a server it lets go stops
   * counting. Without it, any OpenID Connect issuer, such as a cluster's.
   */
  kind: Schema.optionalKey(Schema.Literal("network")),
  /**
   * Labels every instance that joins by this rule gets from the registry, over its own (`game=parkour`, for
   * a target's selector in `vite.config.ts`): how it is found, set in one place, not what it may do. `minekube.com/` ones are the registry's.
   */
  labels: Schema.optionalKey(GrantableLabels),
}).annotate({ identifier: "TrustRule" });
export type TrustRule = typeof TrustRule.Type;

/**
 * Who may run the API's relays (`relay`), manage its networks (`admin`), vouch for a Minecraft player at
 * login (`login`, Minekube's login servers) and run managed instances for the networks that grant it (`host`, its id
 * the token's subject): tokens of an issuer, as a trust
 * rule lets servers into a network. A deployed API gets them from its stage, e.g. the service accounts of the
 * cluster its relay runs in; locally `mk` is the issuer. No static token is ever one of them.
 */
export const Operator = Schema.Struct({ role: Schema.Literals(["relay", "admin", "login", "host"]), ...tokenRule }).annotate({ identifier: "Operator" });
export type Operator = typeof Operator.Type;

/** `MINEKUBE_OPERATORS`, the API's operators as JSON. */
export const Operators = Schema.Array(Operator).annotate({ identifier: "Operators" });

/** `GET /v1/trust?network=…` (as an admin): a network's rules. */
export const TrustRules = Schema.Array(TrustRule).annotate({ identifier: "TrustRules" });

/** `POST /v1/trust` (as an admin): adds or replaces a rule of `network`. */
/** A removed instance: the trust rule that let it in, if that rule is still there and so lets it in again. */
export const Removal = Schema.Struct({ rule: Schema.optionalKey(TrustRule) }).annotate({ identifier: "Removal" });
export type Removal = typeof Removal.Type;

export const TrustRequest = Schema.Struct({ network: NetworkName, rule: TrustRule }).annotate({ identifier: "TrustRequest" });
export type TrustRequest = typeof TrustRequest.Type;

/**
 * An invite to a network (`mk network invite`): a token for a server whose environment issues none a trust rule
 * could cover, like a cluster without a public issuer. It lets one key in, once, before it runs out; from then on
 * the key is the server's identity. The server shows it like any token (`join` in `connector.json`).
 */
export const invitePrefix = "mki_";

/** `POST /v1/invites` (as the network's owner or an admin). */
export const InviteRequest = Schema.Struct({
  network: NetworkName,
  /** Labels the server gets from the registry, as from a trust rule. */
  labels: Schema.optionalKey(GrantableLabels),
  /** How long it works, in seconds: an hour without, a week at most. */
  lifetime: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 7 * 24 * 3600 }))),
}).annotate({ identifier: "InviteRequest" });
export type InviteRequest = typeof InviteRequest.Type;

export const Invite = Schema.Struct({
  network: NetworkName,
  token: Schema.String,
  /** Unix time in milliseconds. */
  expiresAt: Schema.Int,
  /** Where players join the network, `<network>.<domain>`: the API knows its networks' domain, `mk` does not. */
  address: Schema.String,
  /** The iroh URLs of the relays the API knows, for the invited server's `connector.json`. */
  relays: Schema.Array(Schema.String),
}).annotate({ identifier: "Invite" });
export type Invite = typeof Invite.Type;

/**
 * `POST /v1/joins`, signed by the instance key: puts that key into `network` if a rule trusts `token`, or `token`
 * is an unused invite to it. A key already in `network` stays, whatever the token, so a restarting server joins again.
 */
export const JoinRequest = Schema.Struct({ network: NetworkName, token: Schema.String }).annotate({ identifier: "JoinRequest" });
export type JoinRequest = typeof JoinRequest.Type;

// Every network is an OpenID Connect issuer at `<api>/n/<network>`, for anyone: its key set holds its
// instances' keys, which sign their own tokens.

/** `GET /n/<network>/.well-known/openid-configuration`: tokens only, no sign-in, like a Kubernetes cluster's issuer. */
export const OpenIdConfiguration = Schema.Struct({
  issuer: Schema.String,
  jwks_uri: Schema.String,
  response_types_supported: Schema.Array(Schema.String),
  subject_types_supported: Schema.Array(Schema.String),
  id_token_signing_alg_values_supported: Schema.Array(Schema.String),
}).annotate({ identifier: "OpenIdConfiguration" });
export type OpenIdConfiguration = typeof OpenIdConfiguration.Type;

/** An instance's key in its network's key set: the id is the Ed25519 public key (`x`), and also the `kid`. */
export const MemberKey = Schema.Struct({
  kty: Schema.Literal("OKP"),
  crv: Schema.Literal("Ed25519"),
  x: Schema.String,
  kid: InstanceId,
  alg: Schema.Literal("EdDSA"),
  use: Schema.Literal("sig"),
}).annotate({ identifier: "MemberKey" });
export type MemberKey = typeof MemberKey.Type;

/** `GET /n/<network>/jwks`: the keys of the network's instances. */
export const MemberKeys = Schema.Struct({ keys: Schema.Array(MemberKey) }).annotate({ identifier: "MemberKeys" });
export type MemberKeys = typeof MemberKeys.Type;

// The control channel: a WebSocket from the connector to `GET /v1/connect`. The connector proves its key on
// every request (`proofHeaders`); select and peers are plain signed requests (`GET /v1/select`, `/v1/peers`).

/** First message: who the instance is and how to reach it. */
export const Hello = Schema.TaggedStruct("Hello", {
  labels: Labels,
  /** `paper`, `minestom`, `velocity`; becomes `minekube.com/platform`. */
  platform: Schema.String,
  /** The platform's version; becomes `minekube.com/version`. */
  version: Schema.String,
  load: Load,
  relay: Schema.optionalKey(Schema.String),
  addrs: Schema.Array(Schema.String),
}).annotate({ identifier: "Hello" });

/** The SHA-256 of a bundle's bytes, hex: its address in the API. */
export const BundleDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({ identifier: "BundleDigest" });

/** Every 10 s, and when something changed. Silence for 30 s means offline. */
export const Report = Schema.TaggedStruct("Report", {
  load: Load,
  relay: Schema.optionalKey(Schema.String),
  addrs: Schema.Array(Schema.String),
  /** The digests of the bundles the runtime runs now, so the API knows when those it sent are live. */
  bundles: Schema.optionalKey(Schema.Array(BundleDigest)),
}).annotate({ identifier: "Report" });

export const FromConnector = Schema.Union([Hello, Report], { mode: "oneOf" }).annotate({ identifier: "FromConnector" });
export type FromConnector = typeof FromConnector.Type;

/** The instance belongs to no network yet: `mk claim <code> --network <name>` puts it into one. */
export const Unclaimed = Schema.TaggedStruct("Unclaimed", {
  code: Schema.String,
  /** Unix time in milliseconds; a new code follows. */
  expiresAt: Schema.Int,
}).annotate({ identifier: "Unclaimed" });

/** The instance was just claimed; the registry closes the channel and the connector connects again. */
export const Joined = Schema.TaggedStruct("Joined", { network: NetworkName }).annotate({ identifier: "Joined" });

/**
 * The instance is in `network`. `labels` are the ones the registry gave it when it joined (a trust rule's, an
 * invite's), over its own; sent again when they change. Its instance tokens carry them.
 */
export const Welcome = Schema.TaggedStruct("Welcome", { network: NetworkName, labels: Schema.optionalKey(Labels) }).annotate({ identifier: "Welcome" });

// Revisions (docs/network.md, "Revision: alles, was ausgerollt wird"; versions in docs/projects.md): `mk deploy`
// uploads a project's bundles as an immutable revision and assigns it to a label selector of its network. Every instance the selector picks gets
// the revision's bundles for its platform, through its connector, which writes them where the runtime swaps them in.

/** A bundle's name: its file name without `.js` (a game's id, as `mk dev` installs it). */
export const BundleName = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-_a-z0-9]{0,62}[a-z0-9])?$/u)).annotate({ identifier: "BundleName" });

/** Which runtime runs a bundle: `paper` or `minestom` (a game) or `velocity` (a proxy bundle). */
export const BundlePlatform = Schema.Literals(["paper", "minestom", "velocity"]).annotate({ identifier: "BundlePlatform" });

/**
 * A platform's version as the platform names it: Paper by its Minecraft version (`26.3`, `1.21.8`), Velocity by its own
 * (`4.3.1`, `3.4.0-SNAPSHOT`), as PaperMC does; Minestom by its release on Maven Central, a date with a letter for a
 * second release that day and the Minecraft version (`2026.12.05a-26.2`). A bundle records the version its project
 * built and typed it for (`paper.version` in `vite.config.ts`).
 */
export const PlatformVersion = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[0-9]+(\.[0-9]+)*[a-z]?(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$/u),
).annotate({ identifier: "PlatformVersion" });

/**
 * The system labels the registry gives an instance from its `Hello`: its platform (`paper`, `minestom`, `velocity`) and
 * that platform's version.
 */
export const platformLabel = "minekube.com/platform";
export const versionLabel = "minekube.com/version";

/**
 * The version an instance runs, from its `minekube.com/version` label: Paper says its Minecraft version, Velocity its
 * own with the commit and build after a space (`3.4.0-SNAPSHOT (git-8f8b3b2e-b500)`).
 */
export const runningVersion = (label: string) => String.split(String.trim(label), " ")[0] ?? "";

/** Whether an instance whose `minekube.com/version` label is `label` runs `version`, the one a bundle was built for. */
export const runsVersion: {
  (version: string): (label: string) => boolean;
  (label: string, version: string): boolean;
} = dual(2, (label: string, version: string) => runningVersion(label) === version);

/** A bundle of a revision, with the platform version it was built for unless it was uploaded without one. */
export const Bundle = Schema.Struct({
  name: BundleName,
  platform: BundlePlatform,
  digest: BundleDigest,
  version: Schema.optionalKey(PlatformVersion),
}).annotate({ identifier: "Bundle" });
export type Bundle = typeof Bundle.Type;

/** The bundles an instance should run, all of them: the connector removes those it wrote before and no longer gets. */
export const Bundles = Schema.TaggedStruct("Bundles", { bundles: Schema.Array(Bundle) }).annotate({ identifier: "Bundles" });

/**
 * The instance is the managed instance `name` at `generation` (docs/cloud-games.md): sent after admission and before
 * `Bundles`, so a bundle the network assigns finds it when it starts. `definition` is its kind (`Instance.define`) and
 * `input` the kind's input, encoded; only the instance itself gets them. A joined instance never gets `Self`.
 */
export const Self = Schema.TaggedStruct("Self", {
  name: Schema.String,
  generation: Schema.Int,
  definition: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
}).annotate({ identifier: "Self" });

export const FromRegistry = Schema.Union([Unclaimed, Joined, Welcome, Bundles, Self], { mode: "oneOf" }).annotate({ identifier: "FromRegistry" });
export type FromRegistry = typeof FromRegistry.Type;

/** `GET /v1/select?selector=…`: the online instances of the caller's network the selector picks. */
export const InstanceList = Schema.Array(Instance).annotate({ identifier: "InstanceList" });

/** Everything Rust reads or writes, as roots of one JSON Schema document. */
export const wire = [Route, Peers, InstanceList, RelayInfo, ClaimRequest, Claimed, JoinRequest, FromConnector, FromRegistry] as const;

/** An instance proves its key with these headers: its id, the time, and its signature of [`proof`]. */
export const proofHeaders = { id: "x-minekube-instance", at: "x-minekube-at", signature: "x-minekube-signature" } as const;

/** What an instance signs, at most a minute old when the API checks it. */
export const proof: {
  (at: number): (id: string) => string;
  (id: string, at: number): string;
} = dual(2, (id: string, at: number) => `minekube-registry/v1 ${id} ${at}`);

// Accounts (docs/network.md, "Konten"): a Minecraft account is a Minekube account. A player proves it by joining
// a Minekube login server in online mode, which Mojang checks; the server asks the API for a one-time code
// for them, and whatever the player gives the code to (`mk login`) redeems it for a session.

/** A Minecraft: Java Edition account as Mojang authenticated it: its UUID and current name. */
export const Player = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)),
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_]{1,16}$/u)),
}).annotate({ identifier: "Player" });
export type Player = typeof Player.Type;

/** `POST /v1/logins` (a login server): a one-time code for a player who just joined; it runs out at `expiresAt`. */
export const LoginCode = Schema.Struct({ code: Schema.String, expiresAt: Schema.Finite }).annotate({ identifier: "LoginCode" });
export type LoginCode = typeof LoginCode.Type;

/**
 * `GET /v1/logins/:player` (a login server): whether the player linked their account (`mk login` with a code of
 * a login server), and the first networks they own by name, each with whether a version of it is deployed;
 * `truncated` when they own more than these. Nothing else.
 */
export const PlayerNetworks = Schema.Struct({
  linked: Schema.Boolean,
  networks: Schema.Array(Schema.Struct({ name: NetworkName, deployed: Schema.Boolean })),
  truncated: Schema.Boolean,
}).annotate({ identifier: "PlayerNetworks" });
export type PlayerNetworks = typeof PlayerNetworks.Type;

/**
 * `GET /v1/sessions/hub`: where a player plays. `address` is where players get a login code from this API,
 * `play.staging.minekube.net` on staging, none when it names no login server; `domain` is the one its networks are
 * under, `<network>.<domain>`.
 */
export const LoginHub = Schema.Struct({ address: Schema.optionalKey(Schema.String), domain: Schema.optionalKey(Schema.String) }).annotate({ identifier: "LoginHub" });
export type LoginHub = typeof LoginHub.Type;

/** `POST /v1/sessions`: redeems a login code; `device` names the session, e.g. `mk on robins-mac`. */
export const SessionRequest = Schema.Struct({
  code: Schema.String.check(Schema.isMaxLength(32)),
  device: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
}).annotate({ identifier: "SessionRequest" });
export type SessionRequest = typeof SessionRequest.Type;

/** `POST /v1/sessions/refresh`: a session's refresh token, which works once. */
export const RefreshRequest = Schema.Struct({ refresh: Schema.String.check(Schema.isMaxLength(100)) }).annotate({ identifier: "RefreshRequest" });
export type RefreshRequest = typeof RefreshRequest.Type;

/**
 * A session: `access` for every request until `accessExpiresAt`, `refresh` once for the next pair. The session ends
 * at `expiresAt`, or sooner when no refresh came for 30 days; then the player logs in again.
 */
export const Session = Schema.Struct({
  account: Player,
  access: Schema.String,
  accessExpiresAt: Schema.Finite,
  refresh: Schema.String,
  expiresAt: Schema.Finite,
}).annotate({ identifier: "Session" });
export type Session = typeof Session.Type;

/** `POST /v1/networks` (a signed-in account): makes a network the account owns, if nobody has it. */
export const NetworkRequest = Schema.Struct({ network: NetworkName }).annotate({ identifier: "NetworkRequest" });
export type NetworkRequest = typeof NetworkRequest.Type;

/** A network and the account that owns it. */
export const OwnedNetwork = Schema.Struct({ network: NetworkName, owner: Player }).annotate({ identifier: "OwnedNetwork" });
export type OwnedNetwork = typeof OwnedNetwork.Type;

/**
 * A network just made: its name and owner, and, where the API has a default host, whether it would give the network
 * free hosting with its first instance: `free` with room now, `full` while its free networks hold all it keeps for
 * them, `taken` when the account's free networks are others. `reason` says it in words, for a client to show as it
 * is. None without a default host.
 */
export const CreatedNetwork = Schema.Struct({
  network: NetworkName,
  owner: Player,
  hosting: Schema.optionalKey(Schema.Struct({ state: Schema.Literals(["free", "full", "taken"]), reason: Schema.String })),
}).annotate({ identifier: "CreatedNetwork" });
export type CreatedNetwork = typeof CreatedNetwork.Type;

/**
 * Names an account cannot take: Minekube's own hosts under the network domain (`relay`), its hub (`play`), and
 * names that would mislead (`api`, `registry`). An admin can still use them.
 */
export const reservedNetworks: ReadonlySet<string> = new Set([
  "play", "hub", "registry", "relay", "relays", "www", "api", "app", "login", "auth", "admin", "minekube", "status", "docs", "mail", "default",
]);

/** A bundle as `mk deploy` uploads it. */
export const BundleSource = Schema.Struct({
  name: BundleName,
  platform: BundlePlatform,
  source: Schema.String,
  /** The platform version it was built for, as `dist/minekube.json` records it. */
  version: Schema.optionalKey(PlatformVersion),
}).annotate({ identifier: "BundleSource" });
export type BundleSource = typeof BundleSource.Type;

/** What describes a version: a message and a tag, as with `wrangler deploy --message --tag`; `mk deploy` takes the commit's. */
export const VersionMessage = Schema.String.check(Schema.isMaxLength(100)).annotate({ identifier: "VersionMessage" });
export const VersionTag = Schema.String.check(Schema.isMaxLength(25)).annotate({ identifier: "VersionTag" });

/** A revision by its id, or the id's start as `mk` prints it (12 characters or more), among all of the network's. */
export const RevisionRef = Schema.String.check(Schema.isPattern(/^[0-9a-f]{12,64}$/u)).annotate({ identifier: "RevisionRef" });

/**
 * `POST /v1/revisions`: new bundles (`mk deploy`, `mk versions upload`), or an earlier revision again (`mk versions
 * deploy`, `mk rollback`). With a selector, the instances of `network` it picks run the revision from then on, in
 * place of the selector's previous one; other selectors keep theirs. Without one, new bundles are only stored, to
 * assign later.
 */

export const PublishRequest = Schema.Struct({
  network: NetworkName,
  /** A label selector; empty for every instance. Without it, nothing is assigned. */
  selector: Schema.optionalKey(Schema.String),
  bundles: Schema.optionalKey(Schema.Array(BundleSource)),
  revision: Schema.optionalKey(RevisionRef),
  /** Describes new bundles; a revision uploaded before keeps its own. */
  message: Schema.optionalKey(VersionMessage),
  tag: Schema.optionalKey(VersionTag),
}).annotate({ identifier: "PublishRequest" });
export type PublishRequest = typeof PublishRequest.Type;

/**
 * Points a selector back at an earlier revision (`mk rollback`): the one it ran before (its assignment's `previous`),
 * or the one named. Rolling back twice goes forward again.
 */
export const RollbackRequest = Schema.Struct({
  network: NetworkName,
  /** The selector as it was published; empty for every instance. */
  selector: Schema.String,
  revision: Schema.optionalKey(RevisionRef),
}).annotate({ identifier: "RollbackRequest" });
export type RollbackRequest = typeof RollbackRequest.Type;

/** Immutable bundles, addressed by the digest of their list. */
export const Revision = Schema.Struct({
  id: BundleDigest,
  bundles: Schema.Array(Bundle),
  /** Unix time in milliseconds of the first upload. */
  createdAt: Schema.Int,
  /** Who uploaded it: an account's name, or `admin`. */
  by: Schema.String,
  message: Schema.optionalKey(VersionMessage),
  tag: Schema.optionalKey(VersionTag),
}).annotate({ identifier: "Revision" });
export type Revision = typeof Revision.Type;

/** A revision a selector of the network runs. */
export const Assignment = Schema.Struct({
  selector: Schema.String,
  revision: BundleDigest,
  /** Unix time in milliseconds. */
  at: Schema.Int,
  by: Schema.String,
  /** The revision the selector ran before, which `mk rollback` assigns again. */
  previous: Schema.optionalKey(BundleDigest),
}).annotate({ identifier: "Assignment" });
export type Assignment = typeof Assignment.Type;

/** `GET /v1/revisions?network=…`: what runs where, and the revisions there were, newest first. */
export const Revisions = Schema.Struct({ assignments: Schema.Array(Assignment), revisions: Schema.Array(Revision) }).annotate({ identifier: "Revisions" });
export type Revisions = typeof Revisions.Type;
