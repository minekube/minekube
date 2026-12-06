import * as LabelSelector from "@minekube/network/LabelSelector";
import { TrustRule } from "@minekube/network/Registry";
import { BadRequest, Forbidden, NotFound, type Refusal, RegistryApi, Unauthorized } from "@minekube/network/RegistryApi";
import { Config, Console, Data, Effect, FileSystem, Option, Path, Redacted, Schedule, Schema, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { accountApi, session } from "./account.ts";
import { checkout, home } from "./installation.ts";
import * as Operator from "./operator.ts";

/** Where the registry from `apps/registry` runs locally (`mk registry`). */
export const defaultRegistry = "http://localhost:4776";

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
  return Redacted.make((yield* session(registry)).access);
});

class RegistryRefused extends Data.TaggedError("RegistryRefused")<{ readonly status: number; readonly reason: string }> {
  override get message() {
    return `The registry refused (${this.status}): ${this.reason}`;
  }
}

export const registryFlag = Flag.String("registry").pipe(
  Flag.withFallbackConfig(Config.String("MINEKUBE_REGISTRY")),
  Flag.withDefault(defaultRegistry),
  Flag.withDescription("The registry's URL; or MINEKUBE_REGISTRY."),
);

export const networkFlag = Flag.String("network").pipe(Flag.withDescription("The network's name, as in <network>.minekube.net."));

/** The registry's API at `registry`, as an admin or the owner of networks. */
export const api = (registry: string) =>
  Effect.flatMap(managerToken(registry), (token) =>
    HttpApiClient.make(RegistryApi, {
      baseUrl: registry,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    }));

const isRefusal = (error: unknown): error is Refusal =>
  error instanceof BadRequest || error instanceof Unauthorized || error instanceof Forbidden || error instanceof NotFound;
const statuses = { BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404 } as const;

/** Why the registry refused, with its status. */
export const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (isRefusal(error) ? new RegistryRefused({ status: statuses[error._tag], reason: error.reason }) : error));

/** A selector given on the command line, read here so a typo fails before the registry is asked. */
export const selectorOf = (selector: Option.Option<string>) =>
  Option.match(selector, { onNone: () => Effect.succeed({}), onSome: (text) => Effect.map(LabelSelector.parse(text), (parsed) => ({ selector: parsed })) });

export const claimCommand = Command.make("claim", {
  code: Argument.String("code").pipe(Argument.withDescription("The code the instance logs while it belongs to no network.")),
  network: networkFlag,
  registry: registryFlag,
}, ({ code, network, registry }) =>
  Effect.gen(function* () {
    const claimed = yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.claim({ payload: { code: code.toUpperCase(), network } })));
    yield* Console.log(`${claimed.id} is in ${claimed.network} now`);
  })
).pipe(Command.withDescription("Add a new instance to a network with the code it logs. As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."));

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
    const query = { network, ...(yield* selectorOf(selector)) };
    const instances = yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.instances({ query })));
    if (instances.length === 0) return yield* Console.log(`No instances in ${network}${selector._tag === "Some" ? ` match ${selector.value}` : ""}`);
    for (const instance of instances) {
      const load = `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
      const labels = Object.entries(instance.labels).map(([key, value]) => `${key}=${value}`).sort().join(",");
      yield* Console.log(`${instance.id.slice(0, 12)}  ${instance.online ? "online " : "offline"}  ${load.padEnd(7)}  ${labels}`);
    }
  })
).pipe(Command.withDescription("List a network's instances, with their labels, players and whether they are online. As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."));

const issuerFlag = Flag.String("issuer").pipe(Flag.withDescription("The token issuer, exactly as its tokens' iss claim says."));
const subjectFlag = Flag.String("subject").pipe(Flag.withDescription("The subject the rule covers (sub claim)."));

class InvalidLabels extends Data.TaggedError("InvalidLabels")<{ readonly message: string }> {}

/** Labels the registry gives the servers a rule or an invite lets in. */
const labelsFlag = Flag.String("labels").pipe(
  Flag.optional,
  Flag.withDescription("Labels the registry gives each server this lets in, over its own: game=parkour,mode=solo. For selectors, as in mk publish -l."),
);

/** `--labels` as given, read here so a typo fails before the registry is asked. */
const labelsOf = (labels: Option.Option<string>) =>
  Option.match(labels, {
    onNone: () => Effect.succeed<{ readonly labels?: Record<string, string> }>({}),
    onSome: (text) =>
      Effect.forEach(text.split(",").filter((pair) => pair.trim() !== ""), (pair) => {
        const [key, value, ...rest] = pair.split("=").map((part) => part.trim());
        return key === undefined || key === "" || value === undefined || rest.length > 0
          ? Effect.fail(new InvalidLabels({ message: `${pair} is no label: key=value` }))
          : Effect.succeed([key, value] as const);
      }).pipe(Effect.map((pairs) => ({ labels: Object.fromEntries(pairs) }))),
  });

const describeLabels = (labels: Readonly<Record<string, string>> | undefined) =>
  labels === undefined || Object.keys(labels).length === 0 ? "" : `, labeled ${Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(",")}`;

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
  registry: registryFlag,
}, ({ network, issuer, audience, subject, prefix, jwks, labels, registry }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const keys = jwks._tag === "Some" ? { jwks: yield* Schema.decodeEffect(Schema.fromJsonString(TrustRule.fields.jwks))(yield* fs.readFileString(jwks.value)) } : {};
    const given = yield* labelsOf(labels);
    const rule = { issuer, audience, subject, match: prefix ? "prefix" : "exact", ...keys, ...given } satisfies TrustRule;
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
      yield* Console.log(`${rule.issuer}  aud=${rule.audience}  sub ${rule.match === "prefix" ? "starts with" : "is"} ${rule.subject}  (${keys}${describeLabels(rule.labels)})`);
    }
  })
).pipe(Command.withDescription("List the token issuers a network trusts."));

const removeTrust = Command.make("remove", { network: networkFlag, issuer: issuerFlag, subject: subjectFlag, registry: registryFlag }, ({ network, issuer, subject, registry }) =>
  Effect.gen(function* () {
    yield* refused(Effect.flatMap(api(registry), (registry) => registry.admin.distrust({ query: { network, issuer, subject } })));
    yield* Console.log(`${network} no longer trusts ${issuer} for ${subject}`);
  })
).pipe(Command.withDescription("Stop trusting a token issuer for a subject. Servers already in the network stay."));

export const trustCommand = Command.make("trust").pipe(
  Command.withDescription("Which token issuers let servers join a network (OpenID Connect federation). As the owner of the network (mk login), or an admin: MINEKUBE_REGISTRY_TOKEN, a token of the registry's issuer; at the local registry mk is the admin."),
  Command.withSubcommands([addTrust, listTrust, removeTrust]),
);

/** Puts the key `id` into `network` without a code, as only an admin may. */
export const admit = Effect.fn("admit")(function* (registry: string, id: string, network: string) {
  const client = yield* api(registry);
  return yield* refused(client.admin.admit({ payload: { id, network } }));
});

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
    const pkcs8 = new Uint8Array(yield* Effect.promise(() => crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, hex(pkcs8.slice(-32)), { mode: 0o600 });
  }
  const seed = (yield* fs.readFileString(file)).trim();
  const pkcs8 = Uint8Array.from((pkcs8Prefix + seed).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  const key = yield* Effect.promise(() => crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]));
  const jwk = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", key));
  if (jwk.x === undefined) return yield* Effect.die(new Error("An Ed25519 key without its public half"));
  return hex(Uint8Array.from(atob(jwk.x.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0)));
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
 * The local registry: the one already listening on `defaultRegistry`, or one started here in workerd
 * (`bun run dev` in `apps/registry`), until the scope closes. Its output goes to `log`.
 */
export const localRegistry = Effect.fn("localRegistry")(function* (log: string) {
  if (yield* reachable(defaultRegistry)) {
    yield* Console.log(`Using the registry at ${defaultRegistry}`);
    return defaultRegistry;
  }
  const path = yield* Path.Path;
  const root = yield* checkout("The local registry");
  yield* Console.log(`Starting the registry in workerd on ${defaultRegistry}; log in ${log}`);
  // Its operators are this machine's key: mk makes the relay's and its own tokens with it.
  const env = { MINEKUBE_OPERATORS: JSON.stringify(yield* Operator.operators(defaultRegistry)) };
  yield* spawnLogged("registry", ChildProcess.make("bun", ["run", "dev"], { cwd: path.join(root, "apps/registry"), env, extendEnv: true }), log);
  yield* reachable(defaultRegistry).pipe(
    Effect.filterOrFail((up) => up, () => new RegistryRefused({ status: 0, reason: "not up yet" })),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "60 seconds" }))),
    Effect.mapError(() => new RegistryRefused({ status: 0, reason: `not reachable after 60 s, see ${log}` })),
  );
  return defaultRegistry;
});

export const registryCommand = Command.make("registry", {}, () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* localRegistry(path.join(yield* home, "registry.log"));
    yield* Console.log("The registry runs; stop it with Ctrl-C.");
    return yield* Effect.never;
  }).pipe(Effect.scoped)
).pipe(Command.withDescription(`Run the registry locally in workerd on ${defaultRegistry}; it trusts tokens of this machine's key (<home>/operator.json), which mk makes for its relay and itself.`));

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
    yield* Console.log(owned.length === 0 ? "You own no network yet: mk network create <name>" : owned.join("\n"));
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
      `Lets one server into ${invite.network}${describeLabels(given.labels)}, once, until ${new Date(invite.expiresAt).toLocaleString()}. Keep it secret until then: ` +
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
