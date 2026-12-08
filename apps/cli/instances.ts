/**
 * `mk instances` and `mk hosts`: a network's instances, managed (a name, a spec, a desired state, run by a host) and
 * joined (servers that joined by themselves), and the hosts that run the managed ones. Each command is one call of the
 * Minekube API through the same `Instances` service bundles use (`@minekube/network/InstancesClient`); its flags and
 * their checks come from the API's own schemas.
 */
import { EnrollmentCode, HostRecord } from "@minekube/network/Hosts";
import { Change, Desired, EnsureRequest, Grant, GrantedHost, GrantedNetworks, instanceCeiling, InstanceList as InstanceListSchema, type InstanceList, InstancePlatform, InstanceRecord, type Managed, Priority, Spec, Wake } from "@minekube/network/Instances";
import { bearer, Instances, layer as instancesLayer } from "@minekube/network/InstancesClient";
import { Array, Console, DateTime, Effect, Layer, Option, Order, Record, Result, Schema, SchemaIssue, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { unreachable } from "./apis.ts";
import { apiFlag, asOwner, labelsOf, localTime, managerClient, networkFlag, selectorOf } from "./minekube-api.ts";
import { managerToken, refused, whichToken } from "@minekube/alchemy/Manager";
import { docsUrl } from "./help.ts";
import { writeSecret } from "@minekube/alchemy/Operator";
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
      // No host both agree on: the reason says which half is missing (the host's offer, or the network's `uses`).
      return InstanceRefused.make({
        message: `No host serves ${"network" in error && typeof error.network === "string" ? error.network : "this network"}, so its instances cannot start: ${reason}. See ${docsUrl(["hosts"])}`,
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
  property: Flag.String("property").pipe(
    Flag.atLeast(0), Flag.withDefault(noValues),
    Flag.withDescription(`${about(Spec.fields.properties)} As <name>=<value>, such as minestom.entity-view-distance=8.`),
  ),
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

/** `--property name=value` as the spec has it; text without a `=` as a name with no value, for the schema to refuse. */
const propertyOf = (text: string): readonly [string, string] =>
  Option.match(String.indexOf("=")(text), { onNone: () => [text, ""] as const, onSome: (at) => [String.slice(text, 0, at), String.slice(text, at + 1)] as const });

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
      ...(flags.property.length === 0 ? {} : { properties: Record.fromEntries(Array.map(flags.property, propertyOf)) }),
      ...(input === undefined ? {} : { input }),
    };
  });

const priorityFlag = Flag.Int("priority").pipe(Flag.optional, Flag.withDescription(about(Priority)));

const labelsFlag = Flag.String("labels").pipe(
  Flag.optional,
  Flag.withDescription(`${about(EnsureRequest.fields.labels)} As key=value pairs: game=bedwars,mode=solo.`),
);

/** A managed instance in one line: name, phase (and why), desired state, platform, memory. */
const line = (record: Managed) => {
  const state = record.reason === undefined ? record.phase : `${record.phase}:${record.reason}`;
  return `${record.name}  ${state}  generation ${record.generation}, ${record.desired === "Running" ? "running" : "stopped"}${record.priority === 0 ? "" : `, priority ${record.priority}`}${record.wake === "manual" ? ", wakes only by mk instances start" : record.wake === "always" ? ", runs always" : ""}`;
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
    ...(spec.properties === undefined ? [] : [`  properties ${Array.join(Array.map(Record.toEntries(spec.properties), ([name, value]) => `${name}=${value}`), " ")}`]),
    `  labels ${sortedLabels(record.labels) || "-"}`,
    ...(record.host === undefined ? [] : [`  host ${record.host}`]),
    ...Array.map(record.conditions ?? [], ({ type, reason }) => `  ${type}: ${reason}`),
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
  priority: priorityFlag,
  api: apiFlag,
}, ({ name, network, labels, initially, wake, priority, api, ...flags }) =>
  Effect.gen(function* () {
    const spec = yield* specOf(flags);
    const given = yield* labelsOf(labels);
    const request = yield* checked(EnsureRequest, {
      spec,
      ...given,
      ...(Option.isSome(initially) ? { initially: initially.value } : {}),
      ...(Option.isSome(wake) ? { wake: wake.value } : {}),
      ...(Option.isSome(priority) ? { priority: priority.value } : {}),
    });
    const record = yield* withInstances(api, network, using((instances) => instances.ensure(name, request)));
    yield* Console.log(line(record));
  })
).pipe(
  Command.withShortDescription("Create a managed instance, or check its spec"),
  Command.withDescription(
    "Create a managed instance with this spec, or show it if it has this spec already. Another spec is refused (Conflict): mk instances replace changes it.\n\n" +
      "Its host starts it, unless --initially Stopped, and a player's login wakes a stopped one. Labels, --initially, --wake and --priority count only when it is created. " +
      "Where the host's grant has room for fewer than the network asks to run, the instances with the highest priority run first (mk instances get shows OverQuota on the others).",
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
  priority: priorityFlag,
  force: forceFlag,
  ifRevision: ifRevisionFlag,
  api: apiFlag,
}, ({ name, network, labels, priority, force, ifRevision, api, ...flags }) =>
  Effect.gen(function* () {
    const spec = yield* specOf(flags);
    const given = yield* labelsOf(labels);
    const change = yield* checked(Change, { spec, ...given, ...(Option.isSome(priority) ? { priority: priority.value } : {}), ...conditions(force, ifRevision) });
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

const prioritize = Command.make("priority", {
  name: nameArgument,
  priority: Argument.Int("priority").pipe(Argument.withDescription(about(Priority))),
  network: networkFlag,
  api: apiFlag,
}, ({ name, priority, network, api }) =>
  Effect.gen(function* () {
    const change = yield* checked(Change, { priority });
    const record = yield* withInstances(api, network, using((instances) => instances.set(name, change)));
    yield* Console.log(line(record));
  })
).pipe(
  Command.withShortDescription("Set which instances run first when room is short"),
  Command.withDescription(
    "Set a managed instance's priority, a number: when the grants of its host have room for fewer instances than the network asks to run, " +
      "the highest priorities run first (then the oldest), and the rest wait with OverQuota until there is room. Default 0.",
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

/** Takes the joined instance `id` out of `network`, and says whether a join role lets it in again. */
const removeJoined = Effect.fn("removeJoined")(function* (api: string, network: string, id: string) {
  const client = yield* managerClient(api);
  const removal = yield* refused(client.instances.delete({ params: { network, ref: id }, query: {} }));
  yield* Console.log(`${String.slice(id, 0, 12)} is out of ${network} and waits for a network again. Backends that cache ${network}'s key set, as jose's createRemoteJWKSet does for 10 minutes, accept its tokens until they read it again`);
  if (removal.join !== undefined) {
    // Its environment gives it a new token, and the role lets it in again.
    yield* Console.log(`The join role of ${removal.join} let it in and still covers it, so it joins again with its next token. To keep it out: mk access remove join ${removal.join} --network ${network}`);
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
      "it leaves the key set, its control channel closes, and it waits for a network again. A role that still covers it lets it in again with its next token. " +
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
    prioritize,
    deleteInstance,
    watchInstance,
  ]),
);

const hostArgument = Argument.String("host").pipe(Argument.withDescription("The host's id (mk hosts create): host for the local API's own host, else one its owner picked."));

/** `mk hosts list` names neither a network nor a host, or both. */
class WhichHosts extends Schema.TaggedError<WhichHosts, { readonly brand: unique symbol }>()("WhichHosts", { message: Schema.String }) {}

/** A grant's limits in words. */
const limits = (grant: Grant) =>
  `${grant.until === undefined ? "" : `until ${localTime(grant.until)}, `}at most ${grant.maxInstances ?? instanceCeiling} instances, ${grant.maxRunning} running at once, ${grant.maxMemoryMiB} MiB of memory, ${grant.maxVolumeMiB} MiB of volumes, ${grant.egress ?? "limited"} egress${grant.sleepAfterSeconds === undefined ? "" : `, servers stop after ${grant.sleepAfterSeconds} s with no player`}${grant.wake === undefined ? "" : `, instances wake ${Array.join(grant.wake, " or ")}`}`;

/** A host as `mk hosts` shows it: who owns it and whether it can connect. */
const hostLine = (record: HostRecord) =>
  `${record.host}  ${record.owner ?? "no owner (the API's admins manage it)"}  ${record.key === undefined ? (record.enrollmentExpiresAt === undefined ? "no key: mk hosts enroll " + record.host : `enrolls with its code until ${localTime(record.enrollmentExpiresAt)}`) : `key enrolled ${localTime(record.key.enrolledAt)}`}`;

const listHosts = Command.make("list", {
  network: networkFlag.pipe(Flag.optional, Flag.withDescription("Instead of your hosts: the hosts this network uses or was offered, whether each is connected, and their limits.")),
  host: Flag.String("host").pipe(Flag.optional, Flag.withDescription("Instead of your hosts: the networks that offer this host a grant, as the host itself learns them (the ones that use it), and the ones still pending.")),
  json: jsonFlag,
  api: apiFlag,
}, ({ network, host, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    if (Option.isNone(host) && Option.isNone(network)) {
      const owned = yield* refused(client.hosts.list());
      if (json) return yield* printJson(Schema.Array(HostRecord))(owned);
      if (owned.length === 0) return yield* Console.log("You own no host: mk hosts create <host> makes one");
      for (const record of owned) yield* Console.log(hostLine(record));
      return;
    }
    if (Option.isSome(host) && Option.isNone(network)) {
      const granted = yield* refused(client.grant.granted({ params: { host: host.value } }));
      if (json) return yield* printJson(GrantedNetworks)(granted);
      const { capacity } = granted;
      if (capacity !== undefined) {
        yield* Console.log(`${host.value} takes grants of ${capacity.maxRunning} running at once, ${capacity.maxMemoryMiB} MiB of memory and ${capacity.maxVolumeMiB} MiB of volumes in all${capacity.freeVolumeMiB === undefined ? "" : `, and free grants of ${capacity.freeVolumeMiB} MiB of volumes besides`}`);
      }
      if (granted.networks.length === 0) return yield* Console.log(`No network grants ${host.value}: mk hosts grant --network <network> ${host.value} ... grants one`);
      for (const { network, grant, free, pending } of granted.networks) yield* Console.log(`${network}  ${free === true ? "free  " : ""}${pending === true ? `pending: the network does not use ${host.value} yet  ` : ""}${limits(grant)}`);
      return;
    }
    if (Option.isNone(network) || Option.isSome(host)) return yield* WhichHosts.make({ message: "Name either --network, for the hosts a network uses, or --host, for the networks that grant a host, or neither, for your hosts" });
    const hosts = yield* refused(client.instances.hosts({ params: { network: network.value } }));
    if (json) return yield* printJson(Schema.Array(GrantedHost))(hosts);
    if (hosts.length === 0) return yield* Console.log(`${network.value} uses no host: mk access add uses host:<host> --network ${network.value}, and the host's owner grants it (mk hosts grant)`);
    for (const { host, grant, uses, connected } of hosts) {
      const state = [connected ? "connected" : "not connected", uses ? "used" : "not used: mk access add uses host:" + host + " --network " + network.value, grant === undefined ? "no grant yet: its owner runs mk hosts grant" : limits(grant)];
      yield* Console.log(`${host}  ${Array.join(state, "  ")}`);
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List your hosts, a network's hosts or a host's networks"),
  Command.withDescription(
    "Without flags, the hosts you own, with their key. With --network, the hosts a network uses or was offered, whether each is connected, and their limits (the network's owner reads them). " +
      "With --host, the networks that offer a host a grant (the host's owner or an admin reads them).",
  ),
);

const createHost = Command.make("create", {
  host: hostArgument,
  owner: Flag.String("owner").pipe(Flag.optional, Flag.withMetavar("account:<uuid>"), Flag.withDescription("Admins of the API only: the account that owns the host. An admin without --owner makes a host nobody owns, which the API's admins manage.")),
  json: jsonFlag,
  api: apiFlag,
}, ({ host, owner, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const record = yield* refused(client.hosts.put({ params: { host }, payload: Option.isSome(owner) ? { owner: owner.value } : {} }));
    if (json) return yield* printJson(HostRecord)(record);
    yield* Console.log(`${hostLine(record)}`);
    if (record.key === undefined) yield* Console.log(`Next: mk hosts enroll ${host} asks for a code the host enrolls its own key with`);
  })
).pipe(
  Command.withShortDescription("Make a host your account owns"),
  Command.withDescription(
    "Make a host: an id the account owns, whose own key (made on the host, never sent anywhere) shows who it is. Networks that use it (mk access add uses host:<id>) and that you grant (mk hosts grant) run their instances on it. Making a host you own again changes nothing.\n\n" +
      "A host belongs to an account: mk login first. At the local API, mk is an admin and makes the host without an owner.",
  ),
);

const getHost = Command.make("get", { host: hostArgument, json: jsonFlag, api: apiFlag }, ({ host, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const record = yield* refused(client.hosts.get({ params: { host } }));
    if (json) return yield* printJson(HostRecord)(record);
    yield* Console.log(hostLine(record));
  })
).pipe(
  Command.withShortDescription("Show a host"),
  Command.withDescription("Show a host: its owner and whether its key is enrolled. The host's owner or an admin of the API reads it."),
);

const enrollHost = Command.make("enroll", {
  host: hostArgument,
  file: Flag.String("file").pipe(Flag.optional, Flag.withMetavar("file"), Flag.withDescription("Write the code to this file (mode 600), the way the host reads it (--enroll-file), instead of printing it.")),
  json: jsonFlag,
  api: apiFlag,
}, ({ host, file, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const issued = yield* refused(client.hosts.enrollment({ params: { host } }));
    if (Option.isSome(file)) {
      yield* writeSecret(file.value, `${issued.code}\n`);
      return yield* Console.log(`The code is in ${file.value}: it works once, until ${localTime(issued.expiresAt)}. Start the host with --enroll-file ${file.value}`);
    }
    if (json) return yield* printJson(EnrollmentCode)(issued);
    yield* Console.log(issued.code);
    yield* Console.error(`The code works once, until ${localTime(issued.expiresAt)}; a new one takes its place. The host enrolls with it (mk daemon --host --host-id ${host} --enroll-file <file>, or its Secret in Kubernetes).`);
  })
).pipe(
  Command.withShortDescription("Ask for a code a host enrolls its key with"),
  Command.withDescription(
    "Ask for an enrollment code for a host: a secret that works once, for 15 minutes. The host makes its own key, shows the code with the key's public half and proof it holds the private one, and the API takes the key as the host's. " +
      "Enrolling again replaces the key: the old one stops working at once.",
  ),
);

const revokeHostKey = Command.make("revoke-key", { host: hostArgument, api: apiFlag }, ({ host, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    yield* refused(client.hosts.revokeKey({ params: { host } }));
    yield* Console.log(`${host}'s key and any code are revoked, and its sockets close; it enrolls again with a new code (mk hosts enroll ${host})`);
  })
).pipe(
  Command.withShortDescription("Revoke a host's key"),
  Command.withDescription("Revoke a host's key at once, for a key that leaked: every token of it stops working and its sockets close. Its grants stay."),
);

const deleteHost = Command.make("delete", { host: hostArgument, api: apiFlag }, ({ host, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    yield* refused(client.hosts.delete({ params: { host } }));
    yield* Console.log(`${host} is deleted: its key, its code and every network's grant of it are gone, and the id is free`);
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Delete a host"),
  Command.withDescription("Delete a host: its key and codes are revoked, every network's grant of it is taken away (their instances on it stop) and the id is free. Volumes and configuration on the host are never deleted."),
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
  wake: Flag.Literals("wake", Wake.literals).pipe(
    Flag.atLeast(0),
    Flag.withDescription("A wake mode the grant allows an instance, repeatable: onRoute, manual, always (never sleeps, and its host starts it again after a crash). An instance that asks for another runs with the next weaker one and says WakeLimited. Default: as the host's grant there has them, onRoute and manual for a new one."),
  ),
  egress: Flag.Literals("egress", ["limited", "open"]).pipe(
    Flag.optional,
    Flag.withDescription("Where the network's servers may connect: limited to the web's ports at a modest bandwidth, with less CPU per server, as for anyone's code; open for a network you trust. The host says what each means. Default: as the host's grant there has it, limited for a new one."),
  ),
  until: Flag.String("until").pipe(
    Flag.optional,
    Flag.withMetavar("time"),
    Flag.withDescription("The grant ends at this time (such as 2026-12-31T23:59:00Z): afterwards the network's instances on the host stop and say GrantExpired. Default: as the host's grant there has it, never for a new one."),
  ),
  api: apiFlag,
}, ({ host, network, maxRunning, maxMemoryMiB, maxVolumeMiB, maxInstances, sleepAfterSeconds, wake, egress, until, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    // A change of the limits keeps the egress, sleep and wake modes the grant has, unless --egress, --sleep-after-seconds or --wake names them.
    const current = Option.isSome(egress) && Option.isSome(sleepAfterSeconds) && wake.length > 0 ? [] : yield* refused(client.instances.hosts({ params: { network } }));
    const before = Option.getOrUndefined(Array.findFirst(current, (granted) => granted.host === host))?.grant;
    const egressKept = Option.isSome(egress) ? egress.value : before?.egress;
    const sleepKept = Option.isSome(sleepAfterSeconds) ? sleepAfterSeconds.value : before?.sleepAfterSeconds;
    const wakeKept = wake.length > 0 ? Array.dedupe(wake) : before?.wake;
    const untilKept = Option.isSome(until) ? Option.getOrUndefined(Option.map(DateTime.make(until.value), DateTime.toEpochMillis)) : before?.until;
    if (Option.isSome(until) && untilKept === undefined) return yield* WhichHosts.make({ message: `${until.value} is no time: write it as 2026-12-31T23:59:00Z` });
    const grant = yield* checked(Grant, {
      maxRunning,
      maxMemoryMiB,
      maxVolumeMiB,
      ...(Option.isSome(maxInstances) ? { maxInstances: maxInstances.value } : {}),
      ...(egressKept === "open" ? { egress: egressKept } : {}),
      ...(sleepKept === undefined || sleepKept === 0 ? {} : { sleepAfterSeconds: sleepKept }),
      ...(wakeKept === undefined ? {} : { wake: wakeKept }),
      ...(untilKept === undefined ? {} : { until: untilKept }),
    });
    const written = yield* refused(client.grant.grant({ params: { network, host }, payload: grant }));
    yield* Console.log(`${host} offers ${network} to run its managed instances: ${limits(grant)}`);
    if (!written.applied) yield* Console.log(`It takes effect once ${network} uses the host: mk access add uses host:${host} --network ${network}`);
  })
).pipe(
  Command.withShortDescription("Let a host run a network's instances"),
  Command.withDescription(
    "The host's half of hosting a network: offer it to run a network's managed instances, within limits; a grant there was is replaced. " +
      "The network's half is the role uses, which its owner gives (mk access add uses host:<host> --network <network>): instances run where both are written, and until the grant ends (--until).\n\n" +
      "The host's owner or an admin of the API grants. At the local API, mk is the admin.",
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
  Command.withDescription("Take a network's grant from a host: its instances there stop. The host's owner or an admin of the API revokes it; the network's owner takes the role uses back instead (mk access remove uses host:<host>)."),
);

export const hostsCommand = Command.make("hosts").pipe(
  Command.withShortDescription("Make hosts and choose which run a network's instances"),
  Command.withDescription(
    "Hosts run a network's managed instances. A host belongs to an account and has a key of its own; it runs a network where both agree: the host's owner grants the network limits (grant), and the network's owner says it uses the host (mk access add uses host:<host>). " +
      "Without a host both agree on, a network's ensure is refused (NoHost).",
  ),
  Command.withSubcommands([listHosts, createHost, getHost, enrollHost, grantHost, revokeHost, revokeHostKey, deleteHost]),
);
