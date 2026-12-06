import * as LabelSelector from "@minekube/network/LabelSelector";
import { Operators, TrustRule } from "@minekube/network/Registry";
import { defaults, devAddresses, registryStage } from "@minekube/vite/DevSlot";
import { BadRequest, Forbidden, NotFound, RegistryApi, Unauthorized } from "@minekube/network/RegistryApi";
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
 * The token `mk` manages networks at `registry` with: MINEKUBE_REGISTRY_TOKEN, an admin's, short-lived from the
 * registry's issuer (for staging `kubectl create token mk-admin -n minekube-staging --audience <registry>`); for a
 * registry on this machine one `mk` makes, as its admin; else the session of `mk login`, which manages the networks
 * the account owns.
 */
const managerToken = Effect.fn("managerToken")(function* (registry: string) {
  const configured = yield* Config.option(Config.Redacted("MINEKUBE_REGISTRY_TOKEN"));
  if (Option.isSome(configured)) return configured.value;
  if (["localhost", "127.0.0.1"].includes(new URL(registry).hostname)) return yield* Operator.token("admin", registry);
  const { access } = yield* session(registry);
  return Redacted.make(access);
});

class RegistryRefused extends Schema.TaggedError<RegistryRefused, { readonly brand: unique symbol }>()("RegistryRefused", { status: Schema.Int, reason: Schema.String }) {
  override get message() {
    return `The registry refused (${this.status}): ${this.reason}`;
  }
}

export const registryFlag = Flag.String("registry").pipe(
  Flag.withFallbackConfig(Config.String("MINEKUBE_REGISTRY")),
  Flag.withDefault(slotDefault(({ registry }) => `http://localhost:${registry}`)),
  Flag.withDescription(`The registry's URL; or MINEKUBE_REGISTRY. Defaults to the local one (mk registry), http://localhost:${defaults.registry} or as MINEKUBE_DEV_SLOT moves it.`),
);

/** A time as `Date.prototype.toLocaleString` prints it: date and time, in this machine's zone and locale. */
export const localTime = (millis: number) =>
  DateTime.formatLocal(DateTime.makeUnsafe(millis), { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });

export const networkFlag = Flag.String("network").pipe(Flag.withDescription("The network's name: players join it at <network>.<domain>, as <network>.g.minekube.net."));

/** The registry's API at `registry`, as an admin or the owner of networks. */
export const api = (registry: string) =>
  Effect.flatMap(managerToken(registry), (token) =>
    HttpApiClient.make(RegistryApi, {
      baseUrl: registry,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    }));

const isRefusal = Schema.is(Schema.Union([BadRequest, Unauthorized, Forbidden, NotFound]));
const statuses = { BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404 } as const;

/** Why the registry refused, with its status. */
export const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (isRefusal(error) ? RegistryRefused.make({ status: statuses[error._tag], reason: error.reason }) : error));

/** A selector given on the command line, read here so a typo fails before the registry is asked. */
export const selectorOf = (selector: Option.Option<string>) =>
  Option.match(selector, { onNone: () => Effect.succeed({}), onSome: (text) => Effect.map(LabelSelector.parse(text), (parsed) => ({ selector: parsed })) });

export const claimCommand = Command.make("claim", {
  code: Argument.String("code").pipe(Argument.withDescription("The code the instance logs while it belongs to no network.")),
  network: networkFlag,
  registry: registryFlag,
}, ({ code, network, registry }) =>
  Effect.gen(function* () {
    const claimed = yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.claim({ payload: { code: String.toUpperCase(code), network } })));
    yield* Console.log(`${claimed.id} is in ${claimed.network} now`);
  })
).pipe(Command.withDescription("Add a new instance to a network with the code it logs. As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."));

const removeInstance = Command.make("remove", {
  id: Argument.String("id").pipe(Argument.withDescription("The instance id, or its first characters as mk instances shows them.")),
  network: networkFlag,
  registry: registryFlag,
}, ({ id, network, registry }) =>
  Effect.gen(function* () {
    if (!/^[0-9a-f]+$/u.test(id)) return yield* RegistryRefused.make({ status: 400, reason: `${id === "" ? "An empty id" : id} names no instance: give its id, or its start as mk instances shows it` });
    const client = yield* api(registry);
    // A prefix names the one instance of the network whose id starts with it.
    const listed = /^[0-9a-f]{64}$/u.test(id) ? [{ id }] : yield* refused(client.admin.instances({ query: { network } }));
    const matching = Array.filter(Array.map(listed, (instance) => instance.id), String.startsWith(id));
    const [only, ...others] = matching;
    if (only === undefined || others.length > 0) {
      return yield* RegistryRefused.make({ status: 404, reason: only === undefined ? `No instance of ${network} starts with ${id}` : `${id} names ${matching.length} instances of ${network}: give more of the id` });
    }
    const removal = yield* refused(client.admin.remove({ query: { network, id: only } }));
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
  registry: registryFlag,
}, ({ network, selector, registry }) =>
  Effect.gen(function* () {
    const selected = yield* selectorOf(selector);
    const query = { network, ...selected };
    const instances = yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.instances({ query })));
    if (instances.length === 0) return yield* Console.log(`No instances in ${network}${selector._tag === "Some" ? ` match ${selector.value}` : ""}`);
    for (const instance of instances) {
      const load = `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
      const labels = Array.join(Array.sort(Array.map(Record.toEntries(instance.labels), ([key, value]) => `${key}=${value}`), Order.String), ",");
      yield* Console.log(`${String.slice(instance.id, 0, 12)}  ${instance.online ? "online " : "offline"}  ${String.padEnd(load, 7)}  ${labels}`);
    }
  })
).pipe(
  Command.withDescription("List a network's instances, with their labels, players and whether they are online. As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."),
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

/** `--labels` as given, read here so a typo fails before the registry is asked. */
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
    Flag.withDescription("The issuer's public key set as a file, for an issuer the registry cannot reach. Otherwise it reads it through the issuer's OpenID discovery."),
  ),
  labels: labelsFlag,
  networkIssuer: Flag.Boolean("network-issuer").pipe(
    Flag.withDefault(false),
    Flag.withDescription("The issuer is another Minekube network, https://<registry>/n/<network>: its token lets in only the server whose key signed it, and the keys come from that registry, so leave out --jwks."),
  ),
  registry: registryFlag,
}, ({ network, issuer, audience, subject, prefix, jwks, labels, networkIssuer, registry }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let keys: { readonly jwks?: typeof TrustRule.fields.jwks.Type } = {};
    if (Option.isSome(jwks)) {
      const json = yield* fs.readFileString(jwks.value);
      keys = { jwks: yield* Schema.decodeEffect(Schema.fromJsonString(TrustRule.fields.jwks))(json) };
    }
    const given = yield* labelsOf(labels);
    const rule = { ...(networkIssuer ? { kind: "network" as const } : {}), issuer, audience, subject, match: prefix ? "prefix" : "exact", ...keys, ...given } satisfies TrustRule;
    yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.trust({ payload: { network, rule } })));
    yield* Console.log(`${network} lets in servers with a token of ${issuer} for ${audience} whose subject ${prefix ? "starts with" : "is"} ${subject}${describeLabels(rule.labels)}`);
  })
).pipe(Command.withDescription("Let servers join a network with a token their environment gives them (a cluster's service account, a CI job), instead of a claim code."));

const listTrust = Command.make("list", { network: networkFlag, registry: registryFlag }, ({ network, registry }) =>
  Effect.gen(function* () {
    const rules = yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.rules({ query: { network } })));
    if (rules.length === 0) return yield* Console.log(`${network} trusts no token issuer`);
    for (const rule of rules) {
      const keys = rule.jwks === undefined ? "keys by discovery" : `${rule.jwks.keys.length === 1 ? "1 key" : `${rule.jwks.keys.length} keys`} given`;
      const kind = rule.kind === "network" ? "network, " : "";
      yield* Console.log(`${rule.issuer}  aud=${rule.audience}  sub ${rule.match === "prefix" ? "starts with" : "is"} ${rule.subject}  (${kind}${keys}${describeLabels(rule.labels)})`);
    }
  })
).pipe(Command.withDescription("List the token issuers a network trusts."));

const removeTrust = Command.make("remove", { network: networkFlag, issuer: issuerFlag, subject: subjectFlag, registry: registryFlag }, ({ network, issuer, subject, registry }) =>
  Effect.gen(function* () {
    yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.distrust({ query: { network, issuer, subject } })));
    yield* Console.log(`${network} no longer trusts ${issuer} for ${subject}, and the servers it let in are out`);
  })
).pipe(Command.withDescription("Stop trusting a token issuer for a subject. The servers the rule let in leave the network with it."));

export const trustCommand = Command.make("trust").pipe(
  Command.withDescription("Which token issuers let servers join a network (OpenID Connect federation). As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."),
  Command.withSubcommands([addTrust, listTrust, removeTrust]),
);

/** Puts the key `id` into `network` without a code, as only an admin may. */
export const admit = Effect.fn("admit")(function* (registry: string, id: string, network: string) {
  const client = yield* api(registry);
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

const reachable = (registry: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(`${registry}/v1/peers`)).pipe(
    Effect.timeout("2 seconds"),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/**
 * The local registry: the one already listening on `port` (this dev slot's by default), or one started here in
 * workerd (`bun run dev` in `apps/registry`), until the scope closes. Its output goes to `log`.
 */
export const localRegistry = Effect.fn("localRegistry")(function* (log: string, port?: number) {
  const listen = port ?? (yield* devAddresses).registry;
  const url = `http://localhost:${listen}`;
  if (yield* reachable(url)) {
    yield* Console.log(`Using the registry at ${url}`);
    return url;
  }
  const path = yield* Path.Path;
  const root = yield* checkout("The local registry");
  yield* Console.log(`Starting the registry in workerd on ${url}; log in ${log}`);
  // Its operators are this machine's key: mk makes the relay's and its own tokens with it.
  const operators = yield* Operator.operators(url);
  const env = {
    DO_NOT_TRACK: "1",
    MINEKUBE_OPERATORS: yield* Schema.encodeEffect(Schema.fromJsonString(Operators))(operators),
    MINEKUBE_REGISTRY_PORT: `${listen}`,
  };
  // Alchemy keeps its state in .alchemy where it runs: a dev slot's registry in apps/registry, under the slot's
  // stage; one on a port of no slot (a test's) in a directory of its own, removed when it stops.
  const app = path.join(root, "apps/registry");
  const stage = registryStage(listen);
  const cwd = Option.isSome(stage) ? app : yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "minekube-registry-" });
  const alchemy = ChildProcess.make(
    path.join(app, "node_modules/.bin/alchemy"),
    ["dev", path.join(app, "registry.run.ts"), "--stage", Option.getOrElse(stage, () => "dev"), "--no-input"],
    { cwd, env, extendEnv: true },
  );
  yield* spawnLogged("registry", alchemy, log);
  yield* reachable(url).pipe(
    Effect.filterOrFail((up) => up, () => RegistryRefused.make({ status: 0, reason: "not up yet" })),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "60 seconds" }))),
    Effect.mapError(() => RegistryRefused.make({ status: 0, reason: `not reachable after 60 s, see ${log}` })),
  );
  return url;
});

export const registryCommand = Command.make("registry", {
  port: Flag.Int("port").pipe(Flag.withDefault(slotDefault(({ registry }) => registry)), Flag.withDescription(
    `The port, ${defaults.registry} by default, moved by MINEKUBE_DEV_SLOT; another for a second registry on this machine, which mk then reaches with --registry and that port. Each slot's registry keeps its own state; one on any other port gets a throwaway state.`,
  )),
}, ({ port }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const minekubeHome = yield* home;
    yield* localRegistry(path.join(minekubeHome, "registry.log"), port);
    yield* Console.log("The registry runs; stop it with Ctrl-C.");
    return yield* Effect.never;
  }).pipe(Effect.scoped)
).pipe(Command.withDescription(`Run the registry locally in workerd on http://localhost:${defaults.registry} (MINEKUBE_DEV_SLOT moves it); it trusts tokens of this machine's key (<home>/operator.json), which mk makes for its relay and itself.`));

const createNetwork = Command.make("create", {
  name: Argument.String("name").pipe(Argument.withDescription("The network's name: players join it at <name>.<domain>.")),
  registry: registryFlag,
}, ({ name, registry }) =>
  Effect.gen(function* () {
    const created = yield* refused(Effect.flatMap(accountApi(registry), (api) => api.account.create({ payload: { network: name } })));
    yield* Console.log(`${created.owner.name} owns ${created.network} now. Add servers with mk claim or mk trust add --network ${created.network}`);
  })
).pipe(Command.withDescription("Make a network your account owns (mk login first). The name must be free."));

const listNetworks = Command.make("list", { registry: registryFlag }, ({ registry }) =>
  Effect.gen(function* () {
    const owned = yield* refused(Effect.flatMap(accountApi(registry), (api) => api.account.networks()));
    yield* Console.log(owned.length === 0 ? "You own no network yet: mk network create <name>" : Array.join(owned, "\n"));
  })
).pipe(Command.withDescription("The networks your account owns."));

const inviteToNetwork = Command.make("invite", {
  name: Argument.String("name").pipe(Argument.withDescription("The network.")),
  hours: Flag.Int("hours").pipe(Flag.withDefault(1), Flag.withDescription("How long the invite works, 1 to 168 hours.")),
  labels: labelsFlag,
  registry: registryFlag,
}, ({ name, hours, labels, registry }) =>
  Effect.gen(function* () {
    const client = yield* api(registry);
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
