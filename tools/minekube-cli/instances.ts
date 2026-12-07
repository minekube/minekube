/**
 * `mk instances` and `mk hosts`: a network's instances, managed (a name, a spec, a desired state, run by a host) and
 * joined (servers that joined by themselves), and the hosts that run the managed ones. Each command is one call of the
 * Minekube API through the same `Instances` service bundles use (`@minekube/network/InstancesClient`); its flags and
 * their checks come from the API's own schemas.
 */
import { Change, Desired, type Development, EnsureRequest, Grant, GrantedHost, GrantedNetworks, instanceCeiling, InstanceList as InstanceListSchema, type InstanceList, InstancePlatform, InstanceRecord, type Managed, Spec, Wake } from "@minekube/network/Instances";
import { bearer, Instances, layer as instancesLayer } from "@minekube/network/InstancesClient";
import type { Config } from "@minekube/vite/Config";
import * as Fixed from "@minekube/vite/Fixed";
import { Array, Console, Effect, Layer, Option, Order, Record, Result, Schema, SchemaIssue, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { unreachable } from "./apis.ts";
import { apiFlag, asOwner, labelsOf, managerClient, managerToken, networkFlag, refused, selectorOf, whichToken } from "./minekube-api.ts";
import { docsUrl } from "./help.ts";
import { jsonFlag, printJson } from "./output.ts";

/** None of a flag one may repeat: one given no times is no required flag. */
const noValues: ReadonlyArray<string> = [];

/**
 * The network's instances at `api`, as `mk` manages them: as an admin or the network's owner. Without a token (not
 * logged in, or the session ended) it fails with what to do, as every command of `mk` tells it.
 */
const instancesAt = (api: string, network: string) =>
  Layer.unwrap(Effect.map(managerToken(api), (token) => instancesLayer({ api, network }).pipe(Layer.provide(bearer(token)))));

/** A refusal of the API about an instance, as `mk` tells it. */
class InstanceRefused extends Schema.TaggedError<InstanceRefused, { readonly brand: unique symbol }>()("InstanceRefused", { message: Schema.String }) {}

/** What `mk` says for each refusal: the API's reason, and what to do about it where there is something. */
const told = (error: { readonly _tag: string; readonly message: string } & ({ readonly reason: string } | {})) => {
  const reason = "reason" in error ? error.reason : error.message;
  switch (error._tag) {
    case "Occupied":
      return InstanceRefused.make({ message: `${reason}: --force does it anyway, and its players are disconnected` });
    case "NoHost":
      // An API without a default host, such as one of your own: a host has to be granted to the network first.
      return InstanceRefused.make({
        message: `No host serves ${"network" in error && typeof error.network === "string" ? error.network : "this network"}, so its instances cannot start. See ${docsUrl(["hosts"])}`,
      });
    case "ApiError":
      // No answer at all, or a token the API does not take: say where mk took it from.
      if ("unreachable" in error && typeof error.unreachable === "string") return InstanceRefused.make({ message: unreachable(error.unreachable) });
      return InstanceRefused.make({ message: "refusal" in error && error.refusal === "Unauthorized" ? `${reason}. ${whichToken}` : reason });
    default:
      return InstanceRefused.make({ message: `${error._tag}: ${reason}` });
  }
};

/** Runs `effect` against the network's instances at `api`, a refusal told as `mk` tells it. */
const withInstances = <A, E extends { readonly _tag: string; readonly message: string }>(api: string, network: string, effect: Effect.Effect<A, E, Instances>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each command is an entry point, with the network it names.
  effect.pipe(Effect.mapError(told), Effect.provide(instancesAt(api, network)));

/** Calls `f` with the network's instances. */
const using = <A, E>(f: (instances: typeof Instances.Service) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const instances = yield* Instances;
    return yield* f(instances);
  });

/**
 * Calls `f` with the network's instances at `api` as they are, then again on every change of what the list shows,
 * until interrupted: what `mk instances list --watch` prints, for `mk dev` to show.
 */
export const eachInstanceList = ({ api, network, f }: { readonly api: string; readonly network: string; readonly f: (list: InstanceList) => Effect.Effect<void> }) =>
  withInstances(api, network, using((instances) => Stream.runForEach(instances.watch({}), f)));

/** A schema's description, for the help of the flag that sets it. */
const about = (schema: Schema.Top) => Schema.resolveAnnotations(schema)?.description ?? "";

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/** One line per problem, each with the field it is in: `spec.resources.memoryMiB: …`. */
const problems = (issue: SchemaIssue.Issue) =>
  Array.join(Array.map(formatter(issue).issues, ({ path, message }) => {
    const field = Array.join(Array.map(path ?? [], (key) => (typeof key === "object" ? globalThis.String(key.key) : globalThis.String(key))), ".");
    return field === "" ? message : `${field}: ${message}`;
  }), "\n");

class InvalidRequest extends Schema.TaggedError<InvalidRequest, { readonly brand: unique symbol }>()("InvalidRequest", { message: Schema.String }) {}

/** `value` as `schema` takes it, or every problem with it, each by its field. */
const checked = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value, { errors: "all", onExcessProperty: "error" }).pipe(
    Effect.mapError((error) => InvalidRequest.make({ message: problems(error.issue) })),
  );

const nameArgument = Argument.String("name").pipe(Argument.withDescription("The managed instance's name: lowercase letters, digits and -, at most 63, as players reach it at <name>.<network>.<domain>."));
const refArgument = Argument.String("ref").pipe(Argument.withDescription("A managed instance's name, or a joined instance's key id (or at least its first 8 characters, as mk instances list shows them)."));
const forceFlag = Flag.Boolean("force").pipe(Flag.withDefault(false), Flag.withDescription(about(Change.fields.force)));
const ifRevisionFlag = Flag.Int("if-revision").pipe(Flag.optional, Flag.withDescription(about(Change.fields.ifRevision)));

/** `--force` and `--if-revision` as a change has them. */
const conditions = (force: boolean, ifRevision: Option.Option<number>) => ({
  ...(force ? { force } : {}),
  ...(Option.isSome(ifRevision) ? { ifRevision: ifRevision.value } : {}),
});

const resources = Spec.fields.resources.fields;

/** The flags that make a spec, each described by its field of `Spec`. */
const specFlags = {
  platform: Flag.Literals("platform", InstancePlatform.literals).pipe(Flag.withDescription(about(Spec.fields.platform))),
  version: Flag.String("version").pipe(Flag.withDescription(about(Spec.fields.version))),
  memory: Flag.Int("memory").pipe(Flag.withDescription(about(resources.memoryMiB))),
  cpu: Flag.Int("cpu").pipe(Flag.optional, Flag.withDescription(about(resources.cpuMilli))),
  class: Flag.String("class").pipe(Flag.optional, Flag.withDescription(about(Spec.fields.class))),
  volume: Flag.String("volume").pipe(
    Flag.atLeast(0), Flag.withDefault(noValues),
    Flag.withDescription(`${about(Spec.fields.volumes)} As <path>=<name>:<MiB>, such as /data=main:5120.`),
  ),
  startWithin: Flag.Int("start-within").pipe(Flag.optional, Flag.withDescription(about(Spec.fields.startWithin))),
  definition: Flag.String("definition").pipe(Flag.optional, Flag.withDescription(about(Spec.fields.definition))),
  input: Flag.String("input").pipe(Flag.optional, Flag.withDescription(about(Spec.fields.input))),
};

type SpecFlags = { readonly [K in keyof typeof specFlags]: (typeof specFlags)[K] extends Flag.Flag<infer A> ? A : never };

const JsonText = Schema.fromJsonString(Schema.Json);

/** `--volume /data=main:5120` as the spec has it; anything else as it is, for the schema to refuse with its field. */
const volumeOf = (text: string): readonly [string, unknown] => {
  const [path, volume] = String.split(text, "=");
  const [name, size] = String.split(volume ?? "", ":");
  return [path, { name, sizeMiB: size === undefined ? undefined : Number(size) }];
};

/** The spec the flags make, unchecked: the schema checks it with the rest of the request. */
const specOf = (flags: SpecFlags) =>
  Effect.gen(function* () {
    const input = Option.isSome(flags.input)
      ? yield* Schema.decodeEffect(JsonText)(flags.input.value).pipe(Effect.mapError(() => InvalidRequest.make({ message: "spec.input: --input is no JSON" })))
      : undefined;
    const optional = <A>(key: string, value: Option.Option<A>) => (Option.isSome(value) ? { [key]: value.value } : {});
    return {
      platform: flags.platform,
      version: flags.version,
      resources: { memoryMiB: flags.memory, ...optional("cpuMilli", flags.cpu) },
      ...optional("class", flags.class),
      ...(flags.volume.length === 0 ? {} : { volumes: Record.fromEntries(Array.map(flags.volume, volumeOf)) }),
      ...optional("startWithin", flags.startWithin),
      ...optional("definition", flags.definition),
      ...(input === undefined ? {} : { input }),
    };
  });

const labelsFlag = Flag.String("labels").pipe(
  Flag.optional,
  Flag.withDescription(`${about(EnsureRequest.fields.labels)} As key=value pairs: game=bedwars,mode=solo.`),
);

/** A managed instance in one line: name, phase (and why), desired state, platform, memory. */
const line = (record: Managed) => {
  const state = record.reason === undefined ? record.phase : `${record.phase}:${record.reason}`;
  return `${record.name}  ${state}  generation ${record.generation}, ${record.desired === "Running" ? "running" : "stopped"}${record.wake === "manual" ? ", wakes only by mk instances start" : ""}`;
};

const sortedLabels = (labels: Record.ReadonlyRecord<string, string>) =>
  Array.join(Array.sort(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), Order.String), ",");

/** An instance as `mk instances get` shows it. */
const describe = (record: InstanceRecord) => {
  const member = record.member;
  const server = member === undefined
    ? []
    : [`  server ${member.id} ${member.online ? "online" : "offline"}, ${member.load.players}/${member.load.maxPlayers === 0 ? "-" : member.load.maxPlayers} players`];
  const bundles = record.bundles === undefined || record.bundles.length === 0 ? [] : [`  bundles ${Array.join(Array.map(record.bundles, (digest) => String.slice(digest, 0, 12)), " ")}`];
  if (record._tag === "Joined") return Array.join([`${String.slice(record.member.id, 0, 12)}  joined by itself`, `  labels ${sortedLabels(record.member.labels)}`, ...server, ...bundles], "\n");
  const { spec } = record;
  const volumes = Array.map(Record.toEntries(spec.volumes ?? {}), ([path, volume]) => `${path}=${volume.name}:${volume.sizeMiB}`);
  return Array.join([
    line(record),
    `  ${spec.platform} ${spec.version}, ${spec.resources.memoryMiB} MiB${spec.resources.cpuMilli === undefined ? "" : `, ${spec.resources.cpuMilli} mCPU`}${spec.class === undefined ? "" : `, class ${spec.class}`}`,
    ...(volumes.length === 0 ? [] : [`  volumes ${Array.join(volumes, " ")}`]),
    ...(spec.definition === undefined ? [] : [`  kind ${spec.definition}`]),
    `  labels ${sortedLabels(record.labels) || "-"}`,
    ...(record.host === undefined ? [] : [`  host ${record.host}`]),
    `  revision ${record.revision}, resource version ${record.resourceVersion}`,
    ...server,
    ...bundles,
  ], "\n");
};

const RecordJson = Schema.fromJsonString(InstanceRecord, { space: 2 });

/** A network's instances as `mk instances list` shows them, one per line. */
const table = (list: InstanceList, network: string, selector: Option.Option<string>) => {
  if (list.instances.length === 0) return `No instances in ${network}${Option.isSome(selector) ? ` match ${selector.value}` : ""}`;
  return Array.join(Array.map(list.instances, (record) => {
    const instance = record.member;
    const load = instance === undefined ? "-" : `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
    const shown = instance?.labels ?? (record._tag === "Managed" ? record.labels : {});
    // A managed instance by its name and phase, one that joined by itself by its key id and whether it is online.
    const [name, state] = record._tag === "Managed"
      ? [record.name, record.reason === undefined ? record.phase : `${record.phase}:${record.reason}`]
      : [String.slice(record.member.id, 0, 12), record.member.online ? "online" : "offline"];
    return `${String.padEnd(name, 12)}  ${String.padEnd(state, 9)}  ${String.padEnd(load, 7)}  ${sortedLabels(shown)}`;
  }), "\n");
};

const listInstances = Command.make("list", {
  network: networkFlag,
  selector: Flag.String("selector").pipe(
    Flag.withAlias("l"),
    Flag.withMetavar("selector"),
    Flag.optional,
    Flag.withDescription("A label selector, as kubectl's -l: stage=lobby,region in (eu,us)."),
  ),
  watch: Flag.Boolean("watch").pipe(
    Flag.withAlias("w"),
    Flag.withDefault(false),
    Flag.withDescription("List them again on every change of what the list shows, until Ctrl-C, as kubectl's -w."),
  ),
  json: jsonFlag,
  api: apiFlag,
}, ({ network, selector, watch, json, api }) =>
  Effect.gen(function* () {
    const query = yield* selectorOf(selector);
    const picked = "selector" in query ? query.selector : undefined;
    // With --json and --watch, one list per line.
    const show = (list: InstanceList) => (json ? printJson(InstanceListSchema)(list) : Console.log(table(list, network, selector)));
    yield* withInstances(api, network, using((instances) =>
      watch
        ? Stream.runForEach(instances.watch(picked === undefined ? {} : { selector: picked }), show)
        : Effect.flatMap(instances.list(picked), show)
    ));
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List a network's instances"),
  Command.withDescription(
    "List a network's instances: managed ones by name with their phase, servers that joined by themselves by key id and whether they are online, each with its players and labels.",
  ),
  Command.withExamples([
    { command: "mk instances list --network my-network", description: "Every instance of the network" },
    { command: "mk instances ls --network my-network -l stage=lobby -w", description: "The lobbies, listed again on every change" },
  ]),
);

const getInstance = Command.make("get", {
  ref: refArgument,
  network: networkFlag,
  json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print the instance as the API answers it, as JSON.")),
  api: apiFlag,
}, ({ ref, network, json, api }) =>
  Effect.gen(function* () {
    const record = yield* withInstances(api, network, using((instances) => instances.get(ref)));
    yield* Console.log(json ? yield* Schema.encodeEffect(RecordJson)(record) : describe(record));
  })
).pipe(
  Command.withShortDescription("Show one instance"),
  Command.withDescription("Show one instance: a managed one with its spec, phase, labels, host and server; a joined one with its server."),
);

const ensureInstance = Command.make("ensure", {
  name: nameArgument,
  network: networkFlag,
  ...specFlags,
  labels: labelsFlag,
  initially: Flag.Literals("initially", Desired.literals).pipe(Flag.optional, Flag.withDescription(about(EnsureRequest.fields.initially))),
  wake: Flag.Literals("wake", Wake.literals).pipe(Flag.optional, Flag.withDescription(about(EnsureRequest.fields.wake))),
  api: apiFlag,
}, ({ name, network, labels, initially, wake, api, ...flags }) =>
  Effect.gen(function* () {
    const spec = yield* specOf(flags);
    const given = yield* labelsOf(labels);
    const request = yield* checked(EnsureRequest, {
      spec,
      ...given,
      ...(Option.isSome(initially) ? { initially: initially.value } : {}),
      ...(Option.isSome(wake) ? { wake: wake.value } : {}),
    });
    const record = yield* withInstances(api, network, using((instances) => instances.ensure(name, request)));
    yield* Console.log(line(record));
  })
).pipe(
  Command.withShortDescription("Create a managed instance, or check its spec"),
  Command.withDescription(
    "Create a managed instance with this spec, or show it if it has this spec already. Another spec is refused (Conflict): mk instances replace changes it.\n\n" +
      "Its host starts it, unless --initially Stopped, and a player's login wakes a stopped one. Labels, --initially and --wake count only when it is created.",
  ),
);

/** `mk instances <verb> <name>`: one change, as `set` takes it. */
const setCommand = (verb: "start" | "stop", summary: string, description: string) =>
  Command.make(verb, { name: nameArgument, network: networkFlag, force: forceFlag, ifRevision: ifRevisionFlag, api: apiFlag }, ({ name, network, force, ifRevision, api }) =>
    Effect.gen(function* () {
      const change = yield* checked(Change, { desired: verb === "start" ? "Running" : "Stopped", ...conditions(force, ifRevision) });
      const record = yield* withInstances(api, network, using((instances) => instances.set(name, change)));
      yield* Console.log(line(record));
    })).pipe(Command.withShortDescription(summary), Command.withDescription(description));

const replaceInstance = Command.make("replace", {
  name: nameArgument,
  network: networkFlag,
  ...specFlags,
  labels: labelsFlag,
  force: forceFlag,
  ifRevision: ifRevisionFlag,
  api: apiFlag,
}, ({ name, network, labels, force, ifRevision, api, ...flags }) =>
  Effect.gen(function* () {
    const spec = yield* specOf(flags);
    const given = yield* labelsOf(labels);
    const change = yield* checked(Change, { spec, ...given, ...conditions(force, ifRevision) });
    const record = yield* withInstances(api, network, using((instances) => instances.set(name, change)));
    yield* Console.log(line(record));
  })
).pipe(
  Command.withShortDescription("Give a managed instance a new spec"),
  Command.withDescription(
    "Give a managed instance a new spec, and new labels with --labels: a new generation, which its host starts in place of the old one; its volumes stay. " +
      "Refused while players are on it (Occupied), unless --force.",
  ),
);

class NoInstance extends Schema.TaggedError<NoInstance, { readonly brand: unique symbol }>()("NoInstance", { message: Schema.String }) {}

/** The fewest characters of a key id that name a joined instance in `mk instances delete`. */
const shortestKeyStart = 8;

/**
 * What `mk instances delete <ref>` deletes among the network's `records`: the managed instance named `ref`, else the
 * one joined instance whose key id starts with `ref` (at least 8 hex digits). A managed instance's server is never
 * taken out by its key: it is deleted by its name.
 */
export const deleteTarget = ({ records, ref }: { readonly records: ReadonlyArray<InstanceRecord>; readonly ref: string }): Result.Result<{ readonly _tag: "Managed"; readonly name: string } | { readonly _tag: "Joined"; readonly id: string }, string> => {
  if (ref === "") return Result.fail("An empty name names no instance: give its name, or a joined instance's key id or its start as mk instances list shows it");
  const named = Array.findFirst(records, (record) => record._tag === "Managed" && record.name === ref);
  if (Option.isSome(named)) return Result.succeed({ _tag: "Managed", name: ref });
  const keyed = Array.filter(records, (record) => record.member !== undefined && String.startsWith(ref)(record.member.id));
  if (!/^[0-9a-f]+$/u.test(ref) || keyed.length === 0) return Result.fail(`No instance named ${ref}, and no key id starts with it`);
  if (ref.length < shortestKeyStart) return Result.fail(`${ref} is too short a start of a key id: give at least ${shortestKeyStart} of its characters`);
  const managed = Array.filter(keyed, (record) => record._tag === "Managed");
  const joined = Array.filter(keyed, (record) => record._tag === "Joined");
  const [only, ...others] = joined;
  if (only === undefined || others.length > 0 || managed.length > 0) {
    const candidates = Array.map(keyed, (record) => (record._tag === "Managed" ? `${record.member?.id} (the server of the managed instance ${record.name})` : record.member.id));
    if (keyed.length === 1 && Array.isArrayNonEmpty(managed)) {
      return Result.fail(`${ref} is the key of the managed instance ${managed[0].name}'s server: delete it by its name, mk instances delete ${managed[0].name}`);
    }
    return Result.fail(`${ref} starts ${keyed.length} key ids, so it names none: give more of the one you mean\n  ${Array.join(candidates, "\n  ")}`);
  }
  return Result.succeed({ _tag: "Joined", id: only.member.id });
};

/** Takes the joined instance `id` out of `network`, and says whether a trust rule lets it in again. */
const removeJoined = Effect.fn("removeJoined")(function* (api: string, network: string, id: string) {
  const client = yield* managerClient(api);
  const removal = yield* refused(client.instances.delete({ params: { network, ref: id }, query: {} }));
  yield* Console.log(`${String.slice(id, 0, 12)} is out of ${network} and waits for a network again. Backends that cache ${network}'s key set, as jose's createRemoteJWKSet does for 10 minutes, accept its tokens until they read it again`);
  if (removal.rule !== undefined) {
    // Its environment gives it a new token, and the rule lets it in again.
    const { issuer, subject } = removal.rule;
    yield* Console.log(`A trust rule let it in and still covers it, so it joins again with its next token. To keep it out: mk trust remove --network ${network} --issuer ${issuer} --subject ${subject}`);
  }
});

const deleteInstance = Command.make("delete", {
  ref: refArgument,
  network: networkFlag,
  ifGeneration: Flag.Int("if-generation").pipe(Flag.optional, Flag.withDescription("Only if the managed instance is still at this generation, else Conflict.")),
  api: apiFlag,
}, ({ ref, network, ifGeneration, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const list = yield* refused(client.instances.list({ params: { network }, query: {} }));
    const target = yield* Result.match(deleteTarget({ records: list.instances, ref }), {
      onFailure: (message) => Effect.fail(NoInstance.make({ message })),
      onSuccess: Effect.succeed,
    });
    if (target._tag === "Joined") {
      if (Option.isSome(ifGeneration)) return yield* NoInstance.make({ message: `${ref} joined by itself: it has no generation for --if-generation` });
      return yield* removeJoined(api, network, target.id);
    }
    yield* withInstances(api, network, using((instances) => instances.delete(target.name, Option.isSome(ifGeneration) ? { ifGeneration: ifGeneration.value } : {})));
    yield* Console.log(`${ref} is being deleted: its host stops and removes it; its volumes stay`);
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Delete an instance, or take a joined one out"),
  Command.withDescription(
    "Delete a managed instance by its name: its host stops and removes it, and its volumes stay.\n\n" +
      "Or take a joined instance out of the network by its key id, or by at least its first 8 characters if they start no other key id: " +
      "it leaves the key set, its control channel closes, and it waits for a network again. A trust rule that still covers it lets it in again with its next token. " +
      "A managed instance's server is never taken out by its key.",
  ),
);

const watchInstance = Command.make("watch", { name: nameArgument, network: networkFlag, api: apiFlag }, ({ name, network, api }) =>
  withInstances(api, network, using((instances) => Stream.runForEach(instances.watch(name), (record) => Console.log(line(record)))))
).pipe(
  Command.withShortDescription("Follow a managed instance's changes"),
  Command.withDescription("Show a managed instance, then each change of it as it happens, until it is gone or Ctrl-C."),
);

export const instancesCommand = Command.make("instances").pipe(
  Command.withShortDescription("List, create and change a network's instances"),
  Command.withDescription(
    `A network's instances: managed ones, with a name, a spec and a desired state, which a host runs; and servers that joined by themselves.\n\n${asOwner}`,
  ),
  Command.withSubcommands([
    listInstances,
    getInstance,
    ensureInstance,
    setCommand("start", "Start a managed instance", "Start a managed instance: its host runs it, and it is Ready once its server runs the bundles its labels pick."),
    setCommand(
      "stop",
      "Stop a managed instance",
      "Stop a managed instance; its volumes, key and membership stay, and a player's login wakes it (unless it wakes manually). Refused while players are on it (Occupied), unless --force.",
    ),
    replaceInstance,
    deleteInstance,
    watchInstance,
  ]),
);

const hostArgument = Argument.String("host").pipe(Argument.withDescription("The host's id, the subject of its token: host for the local API's own host, system:serviceaccount:<namespace>:<name> for a host in Kubernetes."));

/** `mk hosts list` names neither a network nor a host, or both. */
class WhichHosts extends Schema.TaggedError<WhichHosts, { readonly brand: unique symbol }>()("WhichHosts", { message: Schema.String }) {}

/** A grant's limits in words. */
const limits = (grant: Grant) =>
  `at most ${grant.maxInstances ?? instanceCeiling} instances, ${grant.maxRunning} running at once, ${grant.maxMemoryMiB} MiB of memory, ${grant.maxVolumeMiB} MiB of volumes, ${grant.egress ?? "limited"} egress${grant.sleepAfterSeconds === undefined ? "" : `, servers stop after ${grant.sleepAfterSeconds} s with no player`}`;

const listHosts = Command.make("list", {
  network: networkFlag.pipe(Flag.optional),
  host: Flag.String("host").pipe(Flag.optional, Flag.withDescription("Instead of --network: the host's id, to list the networks that grant it, as the host itself learns them.")),
  json: jsonFlag,
  api: apiFlag,
}, ({ network, host, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    if (Option.isSome(host) && Option.isNone(network)) {
      const granted = yield* refused(client.grant.granted({ params: { host: host.value } }));
      if (json) return yield* printJson(GrantedNetworks)(granted);
      const { capacity } = granted;
      if (capacity !== undefined) {
        yield* Console.log(`${host.value} takes grants of ${capacity.maxRunning} running at once, ${capacity.maxMemoryMiB} MiB of memory and ${capacity.maxVolumeMiB} MiB of volumes in all${capacity.freeVolumeMiB === undefined ? "" : `, and free grants of ${capacity.freeVolumeMiB} MiB of volumes besides`}`);
      }
      if (granted.networks.length === 0) return yield* Console.log(`No network grants ${host.value}: mk hosts grant --network <network> ${host.value} ... grants one`);
      for (const { network, grant, free } of granted.networks) yield* Console.log(`${network}  ${free === true ? "free  " : ""}${limits(grant)}`);
      return;
    }
    if (Option.isNone(network) || Option.isSome(host)) return yield* WhichHosts.make({ message: "Name either --network, for the hosts a network granted, or --host, for the networks that grant a host" });
    const hosts = yield* refused(client.grant.hosts({ params: { network: network.value } }));
    if (json) return yield* printJson(Schema.Array(GrantedHost))(hosts);
    if (hosts.length === 0) return yield* Console.log(`No host runs ${network.value}'s instances: mk hosts grant --network ${network.value} <host> ... grants one`);
    for (const { host, grant, connected } of hosts) yield* Console.log(`${host}  ${connected ? "connected" : "not connected"}  ${limits(grant)}`);
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List a network's hosts or a host's networks"),
  Command.withDescription("List the hosts a network granted (--network), whether each is connected, and their limits; or the networks that grant a host (--host), with their limits. Admins only for now."),
);

const grantHost = Command.make("grant", {
  host: hostArgument,
  network: networkFlag,
  maxRunning: Flag.Int("max-running").pipe(Flag.withDescription("How many of the network's instances may run at once.")),
  maxMemoryMiB: Flag.Int("max-memory-mib").pipe(Flag.withDescription("How much memory, in MiB, the network's running instances may use together.")),
  maxVolumeMiB: Flag.Int("max-volume-mib").pipe(Flag.withDefault(0), Flag.withDescription("How much, in MiB, the network's volumes may hold together. Default 0: no volumes.")),
  maxInstances: Flag.Int("max-instances").pipe(
    Flag.optional,
    Flag.withDescription(`How many managed instances the network may have, running or not. Default ${instanceCeiling}, the most any network has.`),
  ),
  sleepAfterSeconds: Flag.Int("sleep-after-seconds").pipe(
    Flag.optional,
    Flag.withDescription("Stop each of the network's servers once it had no player for this many seconds, whatever its game does; a join starts it again. One no join wakes (wake: manual) is left running. 0: never. Default: as the host's grant there has it, never for a new one."),
  ),
  egress: Flag.Literals("egress", ["limited", "open"]).pipe(
    Flag.optional,
    Flag.withDescription("Where the network's servers may connect: limited to the web's ports at a modest bandwidth, with less CPU per server, as for anyone's code; open for a network you trust. The host says what each means. Default: as the host's grant there has it, limited for a new one."),
  ),
  api: apiFlag,
}, ({ host, network, maxRunning, maxMemoryMiB, maxVolumeMiB, maxInstances, sleepAfterSeconds, egress, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    // A change of the limits keeps the egress and sleep the grant has, unless --egress or --sleep-after-seconds names one.
    const current = Option.isSome(egress) && Option.isSome(sleepAfterSeconds) ? [] : yield* refused(client.grant.hosts({ params: { network } }));
    const before = Option.getOrUndefined(Array.findFirst(current, (granted) => granted.host === host))?.grant;
    const egressKept = Option.isSome(egress) ? egress.value : before?.egress;
    const sleepKept = Option.isSome(sleepAfterSeconds) ? sleepAfterSeconds.value : before?.sleepAfterSeconds;
    const grant = yield* checked(Grant, {
      maxRunning,
      maxMemoryMiB,
      maxVolumeMiB,
      ...(Option.isSome(maxInstances) ? { maxInstances: maxInstances.value } : {}),
      ...(egressKept === "open" ? { egress: egressKept } : {}),
      ...(sleepKept === undefined || sleepKept === 0 ? {} : { sleepAfterSeconds: sleepKept }),
    });
    yield* refused(client.grant.grant({ params: { network, host }, payload: grant }));
    yield* Console.log(`${host} runs ${network}'s managed instances: ${limits(grant)}`);
  })
).pipe(
  Command.withShortDescription("Let a host run a network's instances"),
  Command.withDescription(
    "Let a host run a network's managed instances, within limits; a grant there was is replaced.\n\n" +
      "Admins only for now: MINEKUBE_API_TOKEN, a token of the API's issuer. At the local API, mk is the admin.",
  ),
);

const revokeHost = Command.make("revoke", { host: hostArgument, network: networkFlag, api: apiFlag }, ({ host, network, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    yield* refused(client.grant.revoke({ params: { network, host } }));
    yield* Console.log(`${host} no longer runs ${network}'s instances; its socket to the network closes`);
  })
).pipe(
  Command.withShortDescription("Take a network's grant from a host"),
  Command.withDescription("Take a network's grant from a host. Admins only for now."),
);

export const hostsCommand = Command.make("hosts").pipe(
  Command.withShortDescription("Choose which hosts run a network's instances"),
  Command.withDescription("Which hosts run a network's managed instances, and within which limits. Without a host, a network's ensure is refused (NoHost)."),
  Command.withSubcommands([listHosts, grantHost, revokeHost]),
);

export const replaceInstancesFlag = Flag.Boolean("replace-instances").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Replace a fixed instance of vite.config.ts whose spec changed even with players on it, who are disconnected; without it that is refused (Occupied)."),
);

/** Why an instance failed, in words; a reason newer than mk as the API says it. */
const reasonText = (reason: string) =>
  reason === "Unschedulable" ? "its host has no room for it right now (full, or past the network's grant); the next join tries again" : reason;

const outcomes: { readonly [C in Fixed.Outcome["change"]]: string } = {
  Created: "created, asleep until a player joins",
  Unchanged: "as vite.config.ts has it",
  Updated: "labels or waking changed",
  Replaced: "replaced with its new spec",
};

/**
 * Ensures the fixed instances of `config` (`instances`) in `network` at `api`, as `mk deploy` and `mk dev` do, and says
 * what became of each; fails with every refusal (`InstancesNotApplied`), once each other instance is ensured.
 * `development` makes each a development instance (`mk dev`'s).
 */
export const ensureFixed = Effect.fn("ensureFixed")(function* (api: string, network: string, config: Config, replace: boolean, development: Option.Option<Development> = Option.none()) {
  if (Record.isEmptyReadonlyRecord(config.instances ?? {})) return;
  const options = Option.match(development, { onNone: () => ({ replace }), onSome: (value) => ({ replace, development: value }) });
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the network's instances for this one step of the command.
  const applied = yield* Effect.provide(Fixed.apply(config, network, options), instancesAt(api, network));
  for (const { name, change, record } of applied.outcomes) {
    yield* Console.log(`Instance ${name} in ${network}: ${outcomes[change]} (generation ${record.generation}, ${record.phase}${record.reason === undefined ? "" : `: ${reasonText(record.reason)}`})`);
  }
  if (applied.unlisted.length > 0) {
    yield* Console.log(`Not in vite.config.ts, left as they are: ${Array.join(applied.unlisted, ", ")}. mk instances delete <name> --network ${network} deletes one.`);
  }
  if (Array.isReadonlyArrayNonEmpty(applied.refused)) return yield* Fixed.InstancesNotApplied.make({ refused: applied.refused });
});
