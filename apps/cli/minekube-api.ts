import { joinAddress } from "./addresses.ts";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { issuerOf, OpenIdConfiguration, Operators, TrustRule, TrustRules } from "@minekube/network/Registry";
import { apiSlot, defaults, devAddresses, devSlot, directoriesOf } from "@minekube/alchemy/DevSlot";
import { BadRequest, Forbidden, NotFound, MinekubeApi, TooManyRequests, Unauthorized } from "@minekube/network/MinekubeApi";
import { Conflict, type InstanceList, NoHost, Occupied, OverQuota, Unsupported } from "@minekube/network/Instances";
import type { Instance } from "@minekube/network/Registry";
import { Array, Config, Console, DateTime, type Duration, Effect, Exit, FileSystem, Option, Path, Record, Redacted, Schedule, Schema, Scope, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Base64Url, Hex } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { accountApi, session } from "./account.ts";
import { apiBundle, ipv6Loopback, workerdBinary, workerdConfig } from "./api-bundle.ts";
import { home, installation, slotDefault } from "./installation.ts";
import * as Operator from "./operator.ts";
import { notePid, stopLeftover } from "./processes.ts";
import { shownDefault } from "./help.ts";

/**
 * The token `mk` manages networks at `api` with: MINEKUBE_API_TOKEN, an admin's, short-lived from the
 * API's issuer (for staging `kubectl create token mk-admin -n minekube-staging --audience <api>`); for an
 * API on this machine one `mk` makes, as its admin; else the session of `mk login`, which manages the networks
 * the account owns.
 */
export const managerToken = Effect.fn("managerToken")(function* (api: string) {
  const configured = yield* Config.option(Config.Redacted("MINEKUBE_API_TOKEN"));
  if (Option.isSome(configured)) return configured.value;
  if (["localhost", "127.0.0.1"].includes(new URL(api).hostname)) return yield* Operator.token("admin", api);
  const { access } = yield* session(api);
  return Redacted.make(access);
});

/** Who may run the commands that manage a network, as their help says it. */
export const asOwner = "Run it as the owner of the network (mk login), or as an admin with MINEKUBE_API_TOKEN, a token of the API's issuer. At the local API, mk is the admin.";

/** What `mk` says when the API refuses its token: where the token came from. */
export const whichToken = "mk uses MINEKUBE_API_TOKEN while it is set, else an admin token of its own for the local API, else the session of mk login";

class ApiRefused extends Schema.TaggedError<ApiRefused, { readonly brand: unique symbol }>()("ApiRefused", { status: Schema.Int, reason: Schema.String }) {
  override get message() {
    // The API's own reason says what is wrong; the status adds nothing for a person.
    return `${this.reason}${this.status === 401 ? `. ${whichToken}` : ""}`;
  }
}

import { apiFlag } from "./apis.ts";
import { afterNetworkCreate, networkDomain, printNext } from "./next.ts";
import { jsonFlag, printJson } from "./output.ts";

export { apiFlag };

/** A time as `Date.prototype.toLocaleString` prints it: date and time, in this machine's zone and locale. */
export const localTime = (millis: number) =>
  DateTime.formatLocal(DateTime.makeUnsafe(millis), { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });

export const networkFlag = Flag.String("network").pipe(Flag.withMetavar("name"), Flag.withDescription("The network's name: players join it at <network>.<domain>, as <network>.g.minekube.net."));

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
).pipe(
  Command.withShortDescription("Add a server to a network with the code it logs"),
  Command.withDescription(`Add a new instance to a network with the code it logs while it belongs to no network.\n\n${asOwner}`),
  Command.withExamples([{ command: "mk claim ABCD2345 --network my-network", description: "Add the server that logged this code" }]),
);

const issuerFlag = Flag.String("issuer").pipe(Flag.withDescription("The token issuer, exactly as its tokens' iss claim says."));
const subjectFlag = Flag.String("subject").pipe(Flag.withDescription("The subject the rule covers (sub claim)."));

class InvalidLabels extends Schema.TaggedError<InvalidLabels, { readonly brand: unique symbol }>()("InvalidLabels", { message: Schema.String }) {}

type Labels = { readonly [key: string]: string };

/** Labels the registry gives the servers a rule or an invite lets in. */
const labelsFlag = Flag.String("labels").pipe(
  Flag.optional,
  Flag.withDescription("Labels the registry gives each server this lets in, over its own: game=parkour,mode=solo. For the selectors of a deployment."),
);

/** `--labels` as given, read here so a typo fails before the API is asked. */
export const labelsOf = (labels: Option.Option<string>) =>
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
).pipe(
  Command.withShortDescription("Trust a token issuer for a subject"),
  Command.withDescription("Let servers join a network with a token their environment gives them (a cluster's service account, a CI job), instead of a claim code."),
);

const listTrust = Command.make("list", { network: networkFlag, json: jsonFlag, api: apiFlag }, ({ network, json, api }) =>
  Effect.gen(function* () {
    const rules = yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.rules({ query: { network } })));
    if (json) return yield* printJson(TrustRules)(rules);
    if (rules.length === 0) return yield* Console.log(`${network} trusts no token issuer`);
    for (const rule of rules) {
      const keys = rule.jwks === undefined ? "keys by discovery" : `${rule.jwks.keys.length === 1 ? "1 key" : `${rule.jwks.keys.length} keys`} given`;
      const kind = rule.kind === "network" ? "network, " : "";
      yield* Console.log(`${rule.issuer}  aud=${rule.audience}  sub ${rule.match === "prefix" ? "starts with" : "is"} ${rule.subject}  (${kind}${keys}${describeLabels(rule.labels)})`);
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List the token issuers a network trusts"),
  Command.withDescription("List the token issuers a network trusts, with the subjects and labels of each rule."),
);

const removeTrust = Command.make("remove", { network: networkFlag, issuer: issuerFlag, subject: subjectFlag, api: apiFlag }, ({ network, issuer, subject, api }) =>
  Effect.gen(function* () {
    yield* refused(Effect.flatMap(managerClient(api), (client) => client.admin.distrust({ query: { network, issuer, subject } })));
    yield* Console.log(`${network} no longer trusts ${issuer} for ${subject}, and the servers it let in are out`);
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Stop trusting a token issuer for a subject"),
  Command.withDescription("Stop trusting a token issuer for a subject. The servers the rule let in leave the network with it."),
);

export const trustCommand = Command.make("trust").pipe(
  Command.withShortDescription("Let servers join a network with their own tokens"),
  Command.withDescription(`Which token issuers let servers join a network (OpenID Connect federation).\n\n${asOwner}`),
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
  return yield* keyIdOf(seed);
});

/** The instance id (the public key, hex) of a connector key, the 32-byte seed it keeps as hex. */
export const keyIdOf = Effect.fn("keyIdOf")(function* (seed: string) {
  const pkcs8 = yield* Effect.fromResult(Hex.decode(pkcs8Prefix + String.trim(seed)));
  const key = yield* Effect.promise(() => crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8), { name: "Ed25519" }, true, ["sign"]));
  const jwk = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", key));
  if (jwk.x === undefined) return yield* Effect.die(new Error("An Ed25519 key without its public half"));
  const publicKey = yield* Effect.fromResult(Base64Url.decode(jwk.x));
  return Hex.encode(publicKey);
});

/** Runs `command` until the scope closes, its output (both streams) written to `log`. */
export const spawnLogged = Effect.fn("spawnLogged")(function* (name: string, command: ChildProcess.Command, log: string, pidIn?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(path.dirname(log), { recursive: true });
  const handle = yield* spawner.spawn(command);
  // Where the next mk finds it, should this one be killed outright and leave it running (`stopLeftover`).
  if (pidIn !== undefined) yield* notePid({ directory: pidIn, pid: handle.pid });
  yield* Effect.forkScoped(Stream.run(handle.all, fs.sink(log)));
  yield* Effect.forkScoped(handle.exitCode.pipe(Effect.tap((code) => Console.error(`${name} exited with code ${code}; see ${log}`))));
});

/** What answers at a local API's URL: the Minekube API, something else that took its port, or nothing yet. */
type Listener = "Api" | "Other" | "None";

/**
 * What answers at `api`. The Minekube API serves every network's discovery document, which names the issuer at the
 * origin it was reached at; any other answer is another server's, as a process that took the port before the API
 * could bind it. A port another server holds is never the API's, however it answers.
 */
const listenerAt = (api: string): Effect.Effect<Listener, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.get(`${api}/n/mk/.well-known/openid-configuration`).pipe(Effect.timeout("2 seconds"), Effect.option);
    if (Option.isNone(response)) return "None";
    if (response.value.status !== 200) return "Other";
    const discovery = yield* HttpClientResponse.schemaBodyJson(OpenIdConfiguration)(response.value).pipe(Effect.option);
    return Option.exists(discovery, ({ issuer }) => issuer === issuerOf(new URL(api).origin, "mk")) ? "Api" : "Other";
  });

/** Another server answers where a local API should: it holds the port. */
export class PortTaken extends Schema.TaggedError<PortTaken, { readonly brand: unique symbol }>()("PortTaken", { url: Schema.String }) {
  override get message() {
    return `Something other than the Minekube API answers on ${this.url}: stop it, or run the API on another port`;
  }
}

/**
 * One line for a checkout whose API kept its state in `apps/platform/api/.alchemy` under `alchemy dev`: that state stays
 * there, unread, as the API keeps it in the Minekube home now.
 */
const movedStateNote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const current = yield* installation;
  if (current._tag !== "Checkout") return;
  const old = path.join(current.root, "apps/platform/api/.alchemy");
  if (!(yield* fs.exists(old))) return;
  const minekubeHome = yield* home;
  yield* Console.log(`The local API keeps its state in ${minekubeHome} now; ${old} is no longer read (remove it to drop this note)`);
});

/**
 * How long workerd gets to drain when its scope closes, before it is killed. It lets every open request finish, and a
 * long-poll of a server that is gone is one of them for up to 25 s: a server killed while it waits leaves its
 * connection half closed, which workerd does not notice, and a second SIGTERM only skips its shutdown delay.
 */
const drainWithin: Duration.Input = "5 seconds";

/**
 * Starts the API in workerd on `port` until the scope closes, its output in `log`; returns once it answers there.
 * `stopWithin` bounds its drain (`drainWithin` unless given).
 */
const startApi = Effect.fn("startApi")(function* (log: string, port: number, settings: Readonly<Record<string, string>> = {}, stopWithin: Duration.Input = drainWithin) {
  const url = `http://localhost:${port}`;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bundle = yield* apiBundle;
  const workerd = yield* workerdBinary;
  yield* Console.log(`Starting the API in workerd on ${url}; log in ${log}`);
  // Its operators are this machine's key: mk makes the relay's and its own tokens with it.
  const operators = yield* Operator.operators(url);
  // A dev slot's API keeps its state in the Minekube home (`api`, `api-<slot>`); one on a port of no slot (a
  // test's) in a directory of its own, removed when it stops.
  const slot = apiSlot(port);
  const state = Option.isSome(slot)
    ? directoriesOf({ root: yield* home, slot: slot.value }).api
    : yield* fs.makeTempDirectoryScoped({ prefix: "minekube-api-" });
  yield* fs.makeDirectory(state, { recursive: true });
  if (Option.isSome(slot)) yield* movedStateNote;
  const config = path.join(state, "workerd.capnp");
  const operatorsJson = yield* Schema.encodeEffect(Schema.fromJsonString(Operators))(operators);
  const ipv6 = yield* ipv6Loopback;
  const text = yield* workerdConfig(bundle, { port, state, operators: operatorsJson, ipv6, settings });
  yield* fs.writeFileString(config, text, { mode: 0o600 });
  // Killed after `stopWithin` of draining. A kill cuts a request where it is: each Durable Object commits its own
  // writes whole (SQLite), and a request across several of them cut midway leaves what a crash of the host leaves,
  // which the API is built to take, as on any host that dies.
  // In the process group of the mk that started it: a terminal that closes ends it too.
  yield* spawnLogged("api", ChildProcess.make(workerd, ["serve", "--experimental", config], { cwd: state, stdin: "ignore", detached: false, forceKillAfter: stopWithin }), log, Option.isSome(slot) ? state : undefined);
  // Until the API answers, or another server does: one that took the port first, which the API then cannot bind.
  const up = Effect.gen(function* () {
    const listener = yield* listenerAt(url);
    if (listener === "Other") return yield* PortTaken.make({ url });
    return listener === "Api";
  });
  const answered = yield* up.pipe(
    Effect.repeat({ until: (answers) => answers, schedule: Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "60 seconds" })) }),
  );
  if (!answered) return yield* ApiRefused.make({ status: 0, reason: `not reachable after 60 s, see ${log}` });
  return url;
});

/**
 * The slot of the API on `port`, when it is the slot `slot` mk runs in: the only one whose API a killed mk left running
 * this mk stops. Never another slot's, which an `--api` aimed at it may name: that one is the other slot's own.
 */
export const ownSlotApi = ({ port, slot }: { readonly port: number; readonly slot: number }) => Option.filter(apiSlot(port), (named) => named === slot);

/**
 * The local API: the one already listening on `port` (this dev slot's by default), or one started here in
 * workerd (`api-bundle.ts`), until the scope closes. Its output goes to `log`. `stopWithin` bounds the drain of one
 * started here when the scope closes: `drainWithin` unless given.
 */
export const localApi = Effect.fn("localApi")(function* (log: string, port?: number, stopWithin: Duration.Input = drainWithin) {
  const listen = port ?? (yield* devAddresses).api;
  const current = yield* devSlot;
  const url = `http://localhost:${listen}`;
  const slot = ownSlotApi({ port: listen, slot: current });
  if (Option.isSome(slot)) {
    const path = yield* Path.Path;
    const state = directoriesOf({ root: yield* home, slot: slot.value }).api;
    const leftover = yield* stopLeftover({ directory: state, marker: path.join(state, "workerd.capnp"), within: "5 seconds" });
    if (Option.isSome(leftover)) yield* Console.log(`Stopped the API a killed mk left running (process ${leftover.value})`);
  }
  const listener = yield* listenerAt(url);
  if (listener === "Other") return yield* PortTaken.make({ url });
  if (listener === "Api") {
    yield* Console.log(`Using the API at ${url}`);
    return url;
  }
  return yield* startApi(log, listen, { MINEKUBE_DEFAULT_HOST: Operator.defaultHost }, stopWithin);
});

/**
 * A local API of its own on a port of no slot, so with a throwaway state, until the scope closes: one per test. The
 * port is free when picked, but another process may bind it before the API does, as anything asking the system for
 * a free port at that moment may get the same one; then the API starts on another. `settings` are the API's own, as
 * `MINEKUBE_API_FAULTS`.
 */
export const throwawayApi = Effect.fn("throwawayApi")(function* (log: string, settings: Readonly<Record<string, string>> = {}) {
  const outer = yield* Effect.scope;
  const attempt = Effect.gen(function* () {
    const scope = yield* Scope.fork(outer);
    const port = yield* Effect.sync(() => {
      const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
      probe.stop(true);
      return probe.port;
    });
    return yield* startApi(log, port, settings).pipe(Scope.provide(scope), Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))));
  });
  return yield* attempt.pipe(Effect.retry({ while: (error) => error._tag === "PortTaken", times: 4 }));
});

export const apiCommand = Command.make("api", {
  port: Flag.Int("port").pipe(Flag.withDefault(slotDefault(({ api }) => api)), shownDefault(`${defaults.api}, moved by MINEKUBE_DEV_SLOT`), Flag.withDescription(
    "The port. Another runs a second API on this machine, which mk reaches with --api and that port. Each slot's API keeps its own state; one on any other port gets a throwaway state.",
  )),
}, ({ port }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const minekubeHome = yield* home;
    // As `mk dev` names it, so the APIs of two slots keep apart logs.
    yield* localApi(path.join(minekubeHome, "logs", `api-${port}.log`), port);
    yield* Console.log("The API runs; stop it with Ctrl-C.");
    return yield* Effect.never;
  }).pipe(Effect.scoped)
).pipe(
  Command.withShortDescription("Run the Minekube API locally"),
  Command.withDescription(
    `Run the Minekube API locally in workerd, on http://localhost:${defaults.api} unless MINEKUBE_DEV_SLOT or --port moves it.\n\n` +
      "It trusts tokens of this machine's key (<home>/operator.json), which mk makes for its relay and itself.",
  ),
);

const createNetwork = Command.make("create", {
  name: Argument.String("name").pipe(Argument.withDescription("The network's name: players join it at <name>.<domain>.")),
  api: apiFlag,
}, ({ name, api }) =>
  Effect.gen(function* () {
    const created = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.create({ payload: { network: name } })));
    const domain = yield* networkDomain(api);
    yield* Console.log(`${created.owner.name} owns ${created.network} now. Players join it at ${joinAddress({ network: created.network, domain, api })}.`);
    // The API's words, as it gives them: free hosting, or why there is none.
    if (created.hosting !== undefined) yield* Console.log(created.hosting.reason);
    yield* printNext(afterNetworkCreate(created.network));
  })
).pipe(
  Command.withShortDescription("Create a network your account owns"),
  Command.withDescription("Create a network your account owns (mk login first). The name must be free."),
);

const listNetworks = Command.make("list", { json: jsonFlag, api: apiFlag }, ({ json, api }) =>
  Effect.gen(function* () {
    const owned = yield* refused(Effect.flatMap(accountApi(api), (client) => client.account.networks()));
    if (json) return yield* printJson(Schema.Array(Schema.String))(owned);
    yield* Console.log(owned.length === 0 ? "You own no network yet: mk network create <name>" : Array.join(owned, "\n"));
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List the networks your account owns"),
  Command.withDescription("List the networks your account owns."),
);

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
).pipe(
  Command.withShortDescription("Make a one-time invite for a server"),
  Command.withDescription(
    "Make a one-time invite for a server whose environment issues no token a trust rule covers (a cluster without a public issuer, a plain VPS). " +
      "The server shows it once to join; from then on its key is its identity.\n\n" +
      "Run it as the owner of the network, or an admin.",
  ),
);

export const networkCommand = Command.make("network").pipe(
  Command.withSubcommands([createNetwork, listNetworks, inviteToNetwork]),
  Command.withShortDescription("Create and list the networks you own"),
  Command.withDescription("The networks your Minecraft account owns: players join each at <network>.<domain>."),
);
