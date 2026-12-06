import * as LabelSelector from "@minekube/network/LabelSelector";
import { Operators, TrustRule } from "@minekube/network/Registry";
import { defaults, devAddresses, apiStage } from "@minekube/vite/DevSlot";
import { BadRequest, Forbidden, NotFound, MinekubeApi, TooManyRequests, Unauthorized } from "@minekube/network/MinekubeApi";
import { Conflict, type InstanceList, NoHost, Occupied, OverQuota, Unsupported } from "@minekube/network/Instances";
import type { Instance } from "@minekube/network/Registry";
import { Array, Config, Console, DateTime, Effect, FileSystem, Option, Order, Path, Record, Redacted, Schedule, Schema, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Base64Url, Hex } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { accountApi, session } from "./account.ts";
import { checkout, home, slotDefault } from "./installation.ts";
import * as Operator from "./operator.ts";

/**
 * The token `mk` manages networks at `api` with: MINEKUBE_API_TOKEN, an admin's, short-lived from the
 * API's issuer (for staging `kubectl create token mk-admin -n minekube-staging --audience <api>`); for an
 * API on this machine one `mk` makes, as its admin; else the session of `mk login`, which manages the networks
 * the account owns.
 */
const managerToken = Effect.fn("managerToken")(function* (api: string) {
  const configured = yield* Config.option(Config.Redacted("MINEKUBE_API_TOKEN"));
  if (Option.isSome(configured)) return configured.value;
  if (["localhost", "127.0.0.1"].includes(new URL(api).hostname)) return yield* Operator.token("admin", api);
  const { access } = yield* session(api);
  return Redacted.make(access);
});

class ApiRefused extends Schema.TaggedError<ApiRefused, { readonly brand: unique symbol }>()("ApiRefused", { status: Schema.Int, reason: Schema.String }) {
  override get message() {
    return `The API refused (${this.status}): ${this.reason}`;
  }
}

export const apiFlag = Flag.String("api").pipe(
  Flag.withFallbackConfig(Config.String("MINEKUBE_API")),
  Flag.withDefault(slotDefault(({ api }) => `http://localhost:${api}`)),
  Flag.withDescription(`The Minekube API's URL; or MINEKUBE_API. Defaults to the local one (mk api), http://localhost:${defaults.api} or as MINEKUBE_DEV_SLOT moves it.`),
);

/** A time as `Date.prototype.toLocaleString` prints it: date and time, in this machine's zone and locale. */
export const localTime = (millis: number) =>
  DateTime.formatLocal(DateTime.makeUnsafe(millis), { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });

export const networkFlag = Flag.String("network").pipe(Flag.withDescription("The network's name: players join it at <network>.<domain>, as <network>.g.minekube.net."));

/** The Minekube API at `api`, as an admin or the owner of networks. */
export const managerClient = (api: string) =>
  Effect.flatMap(managerToken(api), (token) =>
    HttpApiClient.make(MinekubeApi, {
      baseUrl: api,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    }));

// The client decoded each refusal by its tag (the older plain-text ones by their status): some share a status, as
// `Forbidden`, `OverQuota` and `NoHost` do, so the status follows from the tag, never the other way round.
const isRefusal = Schema.is(Schema.Union([BadRequest, Unauthorized, Forbidden, NotFound, TooManyRequests, Conflict, Occupied, OverQuota, NoHost, Unsupported]));
const statuses = { BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404, TooManyRequests: 429, Conflict: 409, Occupied: 423, OverQuota: 403, NoHost: 403, Unsupported: 422 } as const;

/** Why the API refused, with its status. */
export const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (isRefusal(error) ? ApiRefused.make({ status: statuses[error._tag], reason: error.reason }) : error));

/** The servers of a network's instances, those that joined by themselves and the members of managed ones. */
export const membersOf = (list: InstanceList): ReadonlyArray<Instance> =>
  Array.flatMap(list.instances, (record) => (record.member === undefined ? [] : [record.member]));

/** A selector given on the command line, read here so a typo fails before the API is asked. */
export const selectorOf = (selector: Option.Option<string>) =>
  Option.match(selector, { onNone: () => Effect.succeed({}), onSome: (text) => Effect.map(LabelSelector.parse(text), (parsed) => ({ selector: parsed })) });

export const claimCommand = Command.make("claim", {
  code: Argument.String("code").pipe(Argument.withDescription("The code the instance logs while it belongs to no network.")),
  network: networkFlag,
  api: apiFlag,
}, ({ code, network, api }) =>
  Effect.gen(function* () {
    const claimed = yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.claim({ payload: { code: String.toUpperCase(code), network } })));
    yield* Console.log(`${claimed.id} is in ${claimed.network} now`);
  })
).pipe(Command.withDescription("Add a new instance to a network with the code it logs. As the owner of the network (mk login), or an admin: MINEKUBE_API_TOKEN, a token of the API's issuer; at the local API mk is the admin."));

const removeInstance = Command.make("remove", {
  id: Argument.String("id").pipe(Argument.withDescription("The instance id, or its first characters as mk instances shows them.")),
  network: networkFlag,
  api: apiFlag,
}, ({ id, network, api }) =>
  Effect.gen(function* () {
    if (!/^[0-9a-f]+$/u.test(id)) return yield* ApiRefused.make({ status: 400, reason: `${id === "" ? "An empty id" : id} names no instance: give its id, or its start as mk instances shows it` });
    const client = yield* managerClient(api);
    // A prefix names the one instance of the network whose id starts with it.
    const listed = /^[0-9a-f]{64}$/u.test(id) ? [{ id }] : yield* Effect.map(refused(client.instances.list({ params: { network }, query: {} })), membersOf);
    const matching = Array.filter(Array.map(listed, (instance) => instance.id), String.startsWith(id));
    const [only, ...others] = matching;
    if (only === undefined || others.length > 0) {
      return yield* ApiRefused.make({ status: 404, reason: only === undefined ? `No instance of ${network} starts with ${id}` : `${id} names ${matching.length} instances of ${network}: give more of the id` });
    }
    const removal = yield* refused(client.instances.delete({ params: { network, ref: only }, query: {} }));
    yield* Console.log(`${String.slice(only, 0, 12)} is out of ${network} and waits for a network again. Backends that cache ${network}'s key set, as jose's createRemoteJWKSet does for 10 minutes, accept its tokens until they read it again`);
    if (removal.rule !== undefined) {
      // Its environment gives it a new token, and the rule lets it in again.
      const { issuer, subject } = removal.rule;
      yield* Console.log(`A trust rule let it in and still covers it, so it joins again with its next token. To keep it out: mk trust remove --network ${network} --issuer ${issuer} --subject ${subject}`);
    }
  })
).pipe(Command.withDescription("Take an instance out of a network: out of the network's key set, so backends stop trusting its tokens once their cached keys expire, its control channel closed, waiting for a network again. Joining again needs a new code, invite or token."));

export const instancesCommand = Command.make("instances", {
  network: networkFlag,
  selector: Flag.String("selector").pipe(
    Flag.withAlias("l"),
    Flag.optional,
    Flag.withDescription("A label selector, as kubectl's -l: stage=lobby,region in (eu,us)."),
  ),
  api: apiFlag,
}, ({ network, selector, api }) =>
  Effect.gen(function* () {
    const query = yield* selectorOf(selector);
    const { instances: records } = yield* refused(Effect.flatMap(managerClient(api), (client) => client.instances.list({ params: { network }, query })));
    if (records.length === 0) return yield* Console.log(`No instances in ${network}${selector._tag === "Some" ? ` match ${selector.value}` : ""}`);
    for (const record of records) {
      const instance = record.member;
      const load = instance === undefined ? "-" : `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
      const shown = instance?.labels ?? (record._tag === "Managed" ? record.labels : {});
      const labels = Array.join(Array.sort(Array.map(Record.toEntries(shown), ([key, value]) => `${key}=${value}`), Order.String), ",");
      // A managed instance by its name and phase, one that joined by itself by its key id and whether it is online.
      const [name, state] = record._tag === "Managed"
        ? [record.name, record.reason === undefined ? record.phase : `${record.phase}:${record.reason}`]
        : [String.slice(record.member.id, 0, 12), record.member.online ? "online" : "offline"];
      yield* Console.log(`${String.padEnd(name, 12)}  ${String.padEnd(state, 9)}  ${String.padEnd(load, 7)}  ${labels}`);
    }
  })
).pipe(
  Command.withDescription("List a network's instances: managed ones by name with their phase, servers that joined by themselves by key id and whether they are online, each with players and labels. As the owner of the network (mk login), or an admin: MINEKUBE_API_TOKEN, a token of the API's issuer; at the local API mk is the admin."),
  Command.withSubcommands([removeInstance]),
);

const issuerFlag = Flag.String("issuer").pipe(Flag.withDescription("The token issuer, exactly as its tokens' iss claim says."));
const subjectFlag = Flag.String("subject").pipe(Flag.withDescription("The subject the rule covers (sub claim)."));

class InvalidLabels extends Schema.TaggedError<InvalidLabels, { readonly brand: unique symbol }>()("InvalidLabels", { message: Schema.String }) {}

type Labels = { readonly [key: string]: string };

/** Labels the registry gives the servers a rule or an invite lets in. */
const labelsFlag = Flag.String("labels").pipe(
  Flag.optional,
  Flag.withDescription("Labels the registry gives each server this lets in, over its own: game=parkour,mode=solo. For the selectors of targets in vite.config.ts."),
);

/** `--labels` as given, read here so a typo fails before the API is asked. */
const labelsOf = (labels: Option.Option<string>) =>
  Option.match(labels, {
    onNone: () => Effect.succeed<{ readonly labels?: Labels }>({}),
    onSome: (text) =>
      Effect.forEach(Array.filter(String.split(text, ","), (pair) => String.trim(pair) !== ""), (pair) => {
        const [key, value, ...rest] = Array.map(String.split(pair, "="), String.trim);
        return key === undefined || key === "" || value === undefined || rest.length > 0
          ? Effect.fail(InvalidLabels.make({ message: `${pair} is no label: key=value` }))
          : Effect.succeed([key, value] as const);
      }, { concurrency: 1 }).pipe(Effect.map((pairs) => ({ labels: Record.fromEntries(pairs) }))),
  });

const describeLabels = (labels: Labels | undefined) =>
  labels === undefined || Record.isEmptyReadonlyRecord(labels)
    ? ""
    : `, labeled ${Array.join(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), ",")}`;

const addTrust = Command.make("add", {
  network: networkFlag,
  issuer: issuerFlag,
  audience: Flag.String("audience").pipe(Flag.withDefault("minekube"), Flag.withDescription("The audience the tokens are made for (aud claim).")),
  subject: subjectFlag,
  prefix: Flag.Boolean("prefix").pipe(Flag.withDefault(false), Flag.withDescription("Cover every subject that starts with --subject, like system:serviceaccount:games:.")),
  jwks: Flag.File("jwks").pipe(
    Flag.optional,
    Flag.withDescription("The issuer's public key set as a file, for an issuer the API cannot reach. Otherwise it reads it through the issuer's OpenID discovery."),
  ),
  labels: labelsFlag,
  networkIssuer: Flag.Boolean("network-issuer").pipe(
    Flag.withDefault(false),
    Flag.withDescription("The issuer is another Minekube network, https://<api>/n/<network>: its token lets in only the server whose key signed it, and the keys come from that API, so leave out --jwks."),
  ),
  api: apiFlag,
}, ({ network, issuer, audience, subject, prefix, jwks, labels, networkIssuer, api }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let keys: { readonly jwks?: typeof TrustRule.fields.jwks.Type } = {};
    if (Option.isSome(jwks)) {
      const json = yield* fs.readFileString(jwks.value);
      keys = { jwks: yield* Schema.decodeEffect(Schema.fromJsonString(TrustRule.fields.jwks))(json) };
    }
    const given = yield* labelsOf(labels);
    const rule = { ...(networkIssuer ? { kind: "network" as const } : {}), issuer, audience, subject, match: prefix ? "prefix" : "exact", ...keys, ...given } satisfies TrustRule;
    yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.trust({ payload: { network, rule } })));
    yield* Console.log(`${network} lets in servers with a token of ${issuer} for ${audience} whose subject ${prefix ? "starts with" : "is"} ${subject}${describeLabels(rule.labels)}`);
  })
).pipe(Command.withDescription("Let servers join a network with a token their environment gives them (a cluster's service account, a CI job), instead of a claim code."));

const listTrust = Command.make("list", { network: networkFlag, api: apiFlag }, ({ network, api }) =>
  Effect.gen(function* () {
    const rules = yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.rules({ query: { network } })));
    if (rules.length === 0) return yield* Console.log(`${network} trusts no token issuer`);
    for (const rule of rules) {
      const keys = rule.jwks === undefined ? "keys by discovery" : `${rule.jwks.keys.length === 1 ? "1 key" : `${rule.jwks.keys.length} keys`} given`;
      const kind = rule.kind === "network" ? "network, " : "";
      yield* Console.log(`${rule.issuer}  aud=${rule.audience}  sub ${rule.match === "prefix" ? "starts with" : "is"} ${rule.subject}  (${kind}${keys}${describeLabels(rule.labels)})`);
    }
  })
).pipe(Command.withDescription("List the token issuers a network trusts."));

const removeTrust = Command.make("remove", { network: networkFlag, issuer: issuerFlag, subject: subjectFlag, api: apiFlag }, ({ network, issuer, subject, api }) =>
  Effect.gen(function* () {
    yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.distrust({ query: { network, issuer, subject } })));
    yield* Console.log(`${network} no longer trusts ${issuer} for ${subject}, and the servers it let in are out`);
  })
).pipe(Command.withDescription("Stop trusting a token issuer for a subject. The servers the rule let in leave the network with it."));

export const trustCommand = Command.make("trust").pipe(
  Command.withDescription("Which token issuers let servers join a network (OpenID Connect federation). As the owner of the network (mk login), or an admin: MINEKUBE_API_TOKEN, a token of the API's issuer; at the local API mk is the admin."),
  Command.withSubcommands([addTrust, listTrust, removeTrust]),
);

/** Puts the key `id` into `network` without a code, as only an admin may. */
export const admit = Effect.fn("admit")(function* (api: string, id: string, network: string) {
  const client = yield* managerClient(api);
  return yield* refused(client.admin.admit({ payload: { id, network } }));
});

// An Ed25519 private key in PKCS #8 is this prefix and the 32-byte seed the connector keeps (hex).
const pkcs8Prefix = "302e020100300506032b657004220420";

/**
 * The instance id (the public key, hex) for the connector key at `file`, made the way the connector makes it
 * when there is none, so it can be admitted before its instance first starts.
 */
export const instanceId = Effect.fn("instanceId")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(file))) {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const exported = yield* Effect.promise(() => crypto.subtle.exportKey("pkcs8", pair.privateKey));
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, Hex.encode(new Uint8Array(exported).slice(-32)), { mode: 0o600 });
  }
  const seed = yield* fs.readFileString(file);
  const pkcs8 = yield* Effect.fromResult(Hex.decode(pkcs8Prefix + String.trim(seed)));
  const key = yield* Effect.promise(() => crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), { name: "Ed25519" }, true, ["sign"]));
  const jwk = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", key));
  if (jwk.x === undefined) return yield* Effect.die(new Error("An Ed25519 key without its public half"));
  const publicKey = yield* Effect.fromResult(Base64Url.decode(jwk.x));
  return Hex.encode(publicKey);
});

/** Runs `command` until the scope closes, its output (both streams) written to `log`. */
export const spawnLogged = Effect.fn("spawnLogged")(function* (name: string, command: ChildProcess.Command, log: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(path.dirname(log), { recursive: true });
  const handle = yield* spawner.spawn(command);
  yield* Effect.forkScoped(Stream.run(handle.all, fs.sink(log)));
  yield* Effect.forkScoped(handle.exitCode.pipe(Effect.tap((code) => Console.error(`${name} exited with code ${code}; see ${log}`))));
});

const reachable = (api: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(`${api}/v1/peers`)).pipe(
    Effect.timeout("2 seconds"),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/**
 * The local API: the one already listening on `port` (this dev slot's by default), or one started here in
 * workerd (`bun run dev` in `apps/api`), until the scope closes. Its output goes to `log`.
 */
export const localApi = Effect.fn("localApi")(function* (log: string, port?: number) {
  const listen = port ?? (yield* devAddresses).api;
  const url = `http://localhost:${listen}`;
  if (yield* reachable(url)) {
    yield* Console.log(`Using the API at ${url}`);
    return url;
  }
  const path = yield* Path.Path;
  const root = yield* checkout("The local API");
  yield* Console.log(`Starting the API in workerd on ${url}; log in ${log}`);
  // Its operators are this machine's key: mk makes the relay's and its own tokens with it.
  const operators = yield* Operator.operators(url);
  const env = {
    DO_NOT_TRACK: "1",
    MINEKUBE_OPERATORS: yield* Schema.encodeEffect(Schema.fromJsonString(Operators))(operators),
    MINEKUBE_API_PORT: `${listen}`,
  };
  // Alchemy keeps its state in .alchemy where it runs: a dev slot's api in apps/api, under the slot's
  // stage; one on a port of no slot (a test's) in a directory of its own, removed when it stops.
  const app = path.join(root, "apps/api");
  const stage = apiStage(listen);
  const cwd = Option.isSome(stage) ? app : yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "minekube-api-" });
  const alchemy = ChildProcess.make(
    path.join(app, "node_modules/.bin/alchemy"),
    ["dev", path.join(app, "api.run.ts"), "--stage", Option.getOrElse(stage, () => "dev"), "--no-input"],
    { cwd, env, extendEnv: true },
  );
  yield* spawnLogged("api", alchemy, log);
  yield* reachable(url).pipe(
    Effect.filterOrFail((up) => up, () => ApiRefused.make({ status: 0, reason: "not up yet" })),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "60 seconds" }))),
    Effect.mapError(() => ApiRefused.make({ status: 0, reason: `not reachable after 60 s, see ${log}` })),
  );
  return url;
});

export const apiCommand = Command.make("api", {
  port: Flag.Int("port").pipe(Flag.withDefault(slotDefault(({ api }) => api)), Flag.withDescription(
    `The port, ${defaults.api} by default, moved by MINEKUBE_DEV_SLOT; another for a second API on this machine, which mk then reaches with --api and that port. Each slot's API keeps its own state; one on any other port gets a throwaway state.`,
  )),
}, ({ port }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const minekubeHome = yield* home;
    yield* localApi(path.join(minekubeHome, "api.log"), port);
    yield* Console.log("The API runs; stop it with Ctrl-C.");
    return yield* Effect.never;
  }).pipe(Effect.scoped)
).pipe(Command.withDescription(`Run the Minekube API locally in workerd on http://localhost:${defaults.api} (MINEKUBE_DEV_SLOT moves it); it trusts tokens of this machine's key (<home>/operator.json), which mk makes for its relay and itself.`));

const createNetwork = Command.make("create", {
  name: Argument.String("name").pipe(Argument.withDescription("The network's name: players join it at <name>.<domain>.")),
  api: apiFlag,
}, ({ name, api }) =>
  Effect.gen(function* () {
    const created = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.create({ payload: { network: name } })));
    yield* Console.log(`${created.owner.name} owns ${created.network} now. Add servers with mk claim or mk trust add --network ${created.network}`);
  })
).pipe(Command.withDescription("Make a network your account owns (mk login first). The name must be free."));

const listNetworks = Command.make("list", { api: apiFlag }, ({ api }) =>
  Effect.gen(function* () {
    const owned = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.networks()));
    yield* Console.log(owned.length === 0 ? "You own no network yet: mk network create <name>" : Array.join(owned, "\n"));
  })
).pipe(Command.withDescription("The networks your account owns."));

const inviteToNetwork = Command.make("invite", {
  name: Argument.String("name").pipe(Argument.withDescription("The network.")),
  hours: Flag.Int("hours").pipe(Flag.withDefault(1), Flag.withDescription("How long the invite works, 1 to 168 hours.")),
  labels: labelsFlag,
  api: apiFlag,
}, ({ name, hours, labels, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const given = yield* labelsOf(labels);
    const invite = yield* refused(client.admin.invite({ payload: { network: name, lifetime: Math.min(Math.max(hours, 1), 168) * 3600, ...given } }));
    yield* Console.log(invite.token);
    yield* Console.error(
      `Lets one server into ${invite.network}${describeLabels(given.labels)}, once, until ${localTime(invite.expiresAt)}. Keep it secret until then: ` +
        `put it in a file the server's connector.json names as join.token, with join.network ${invite.network}.`,
    );
  })
).pipe(Command.withDescription(
  "Make a one-time invite for a server whose environment issues no token a trust rule covers (a cluster without a public issuer, a plain VPS). " +
    "The server shows it once to join; from then on its key is its identity. As the owner of the network, or an admin.",
));

export const networkCommand = Command.make("network").pipe(
  Command.withSubcommands([createNetwork, listNetworks, inviteToNetwork]),
  Command.withDescription("Networks your Minecraft account owns."),
);
