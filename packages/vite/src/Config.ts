/**
 * What `minekube()` takes in a project's `vite.config.ts` (docs/projects.md, "Die Konfiguration"): the bundles the
 * project builds, each with a name, a platform and an entry, and the targets `mk deploy` rolls them out to, each a
 * network and the servers its selector picks. Nothing is found by convention: a bundle is built because it is named
 * here. Free of Vite, so `mk` reads it without loading the project's Vite.
 */
import { type EnsureRequest, InstanceName, InstancePlatform, Spec, Wake } from "@minekube/network/Instances";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { BundleName, GrantableLabels, NetworkName, PlatformVersion } from "@minekube/network/Registry";
import { Array, Config as EffectConfig, Effect, Option, Record, Schema, SchemaIssue, String } from "effect";
import { dual } from "effect/Function";
import { DevSlotNumber, devNetworkName, localApi } from "./DevSlot.ts";
import packageJson from "../package.json" with { type: "json" };

/**
 * Which runtime runs a bundle: `paper` (a game on a Paper server), `minestom` (a game on a Minestom server),
 * `velocity` (a proxy bundle on a Velocity proxy) or `client` (a bundle in the Minekube client runtime, which
 * `mk dev` installs into the daemon's clients and `mk deploy` never uploads: networks run server bundles only).
 */
export const Platform = Schema.Literals(["paper", "minestom", "velocity", "client"]);
export type Platform = typeof Platform.Type;

/** The platforms a network's servers run; `client` bundles stay on the developer's machine. */
export const deployable = (platform: Platform): platform is "paper" | "minestom" | "velocity" => platform !== "client";

/** The module every bundle of a platform starts with: the Web globals its runtime lacks, then its SDK's setup. */
export const preludes: { readonly [P in Platform]: string } = {
  paper: "@minekube/paper/prelude",
  minestom: "@minekube/minestom/prelude",
  velocity: "@minekube/velocity/prelude",
  client: "@minekube/client/prelude",
};

export const Bundle = Schema.Struct({
  platform: Platform,
  /** The module whose default export is the bundle (`Paper.make`, `Minestom.make`, `Velocity.make`, `Client.make`), from the project root. */
  entry: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Bundle" });
export type Bundle = typeof Bundle.Type;

/** Every server of a network, written out so that a forgotten selector never rolls out to all of them. */
export const everyServer = "*";

const validSelector = Schema.decodeOption(LabelSelector.FromString);

/** What is wrong with `selector` as a target's: empty, or no label selector. */
export const selectorProblem = (selector: string): Option.Option<string> => {
  if (selector === everyServer) return Option.none();
  if (String.trim(selector) === "") return Option.some(`Name the servers: "${everyServer}" for every server of the network, or a label selector such as "channel=canary"`);
  return Option.isSome(validSelector(selector)) ? Option.none() : Option.some(`"${selector}" is no label selector; write it as kubectl -l takes it, such as "channel=canary"`);
};

/** `"*"` for every server of the network, or a label selector as `kubectl -l` takes it: `channel=canary`. */
export const Selector = Schema.String.check(Schema.makeFilter((selector) => Option.getOrElse(selectorProblem(selector), () => true as const)))
  .annotate({ identifier: "Selector" });

const Hostname = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/u));

export const Target = Schema.Struct({
  /** The network's name, as `mk network create` made it. */
  network: NetworkName,
  selector: Selector,
  /**
   * The bundles `mk deploy` uploads for this target, by name: only they go to the servers its selector picks. Every
   * bundle of the project that runs on servers when left out.
   */
  bundles: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Refuse to deploy while a server the selector picks runs another version of a bundle's platform than the one the
   * project names (`paper.version`, `velocity.version`); `mk deploy` only warns without it, as `--strict-versions` does.
   */
  strictVersions: Schema.optionalKey(Schema.Boolean),
  /** Planned: names under the network (`arena` for `arena.<network>.<domain>`) that lead to this target's servers. */
  hostnames: Schema.optionalKey(Schema.Array(Hostname)),
  /** Planned: domains of your own, by CNAME to a hostname of the network, after the registry checked they are yours. */
  domains: Schema.optionalKey(Schema.Array(Hostname)),
}).annotate({ identifier: "Target" });
export type Target = typeof Target.Type;

/** The fields of a target that are designed but not built: `mk deploy` refuses them rather than ignore them. */
export const plannedFields = ["hostnames", "domains"] as const;

export class NotYetSupported extends Schema.TaggedError<NotYetSupported, { readonly brand: unique symbol }>()("NotYetSupported", {
  fields: Schema.Array(Schema.String),
  use: Schema.String,
}) {
  override get message() {
    return `${Array.join(this.fields, " and ")} in vite.config.ts ${this.fields.length === 1 ? "is" : "are"} not yet supported: planned, not built. Remove ${this.fields.length === 1 ? "it" : "them"} to ${this.use}.`;
  }
}

/** Refuses the planned fields among `fields` that are set (with how many entries), rather than ignore them. */
const refusePlanned = (use: string, fields: ReadonlyArray<readonly [string, number]>) => {
  const used = Array.flatMap(fields, ([field, entries]) => (entries > 0 ? [field] : []));
  return used.length === 0 ? Effect.void : Effect.fail(NotYetSupported.make({ fields: used, use }));
};

/** Refuses what a target has that is planned: hostnames and domains. */
export const supportedTarget = <T extends { readonly name: string } & Target>(target: T) =>
  Effect.as(refusePlanned(`deploy to ${target.name}`, Array.map(plannedFields, (field) => [`targets.${target.name}.${field}`, target[field]?.length ?? 0] as const)), target);

export const TargetName = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-_a-z0-9]{0,62}[a-z0-9])?$/u)).annotate({ identifier: "TargetName" });

/**
 * The Vite environment a bundle builds in: `minekube_` and its name with `-` as `_`, since Vite allows only word
 * characters there. Each bundle is an environment of its own, as each Worker is with Cloudflare's plugin: a bundle is
 * one IIFE, and Rolldown writes IIFE only for a single entry. The prefix keeps them apart from the environments of
 * other plugins in the same `vite.config.ts`, such as a Worker named like a bundle, and from Vite's own.
 */
export const environmentName = (bundle: string) => `minekube_${String.replaceAll(bundle, "-", "_")}`;

const isBundleName = Schema.is(BundleName);
const isTargetName = Schema.is(TargetName);

const Bundles = Schema.Record(Schema.String, Bundle).check(Schema.makeFilter((bundles) => {
  const names: ReadonlyArray<string> = Record.keys(bundles);
  if (names.length === 0) return "Name at least one bundle, such as { game: { platform: \"paper\", entry: \"src/game.ts\" } }: nothing is built by convention";
  const invalid = Array.findFirst(names, (name): boolean => !isBundleName(name));
  if (Option.isSome(invalid)) return `${invalid.value} is no bundle name: lowercase letters, digits, - and _, as the file a server runs is named`;
  const seen = new Map<string, string>();
  for (const name of names) {
    const other = seen.get(environmentName(name));
    if (other !== undefined) return `${other} and ${name} would share the Vite environment ${environmentName(name)}; rename one`;
    seen.set(environmentName(name), name);
  }
  return true;
}));

/**
 * What is wrong with `chosen` as the bundles a deploy uploads, of the project's `bundles`: none at all, one named twice,
 * one the project does not build, or one that runs in clients.
 */
export const chosenBundlesProblem = ({ bundles, chosen }: { readonly bundles: { readonly [name: string]: Bundle }; readonly chosen: ReadonlyArray<string> }): Option.Option<string> => {
  if (chosen.length === 0) return Option.some("names no bundle; leave it out to deploy every bundle that runs on servers");
  const servers = Array.map(Array.filter(Record.toEntries(bundles), ([, bundle]) => deployable(bundle.platform)), ([name]) => name);
  const seen = new Set<string>();
  for (const name of chosen) {
    if (seen.has(name)) return Option.some(`names ${name} twice`);
    seen.add(name);
    const bundle = Record.get(bundles, name);
    if (Option.isNone(bundle)) return Option.some(`${name} is no bundle of the project; it has ${Array.join(servers, ", ")}`);
    if (!deployable(bundle.value.platform)) return Option.some(`${name} runs in clients, not on a network's servers`);
  }
  return Option.none();
};

/** A Minekube API: `local`, the one `mk api` runs on this machine, or its URL. */
const ApiUrl = Schema.String.check(Schema.makeFilter((url) => {
  if (url === "local") return true;
  const parsed = URL.parse(url);
  return (parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")) || `"${url}" is no API URL; write it as https://api.example.com, or local for mk api`;
}));

/** How the project develops on this machine: locally by default, touching no Minekube API. */
export const Dev = Schema.Struct({
  /**
   * A network the dev server (`mk server`) joins when it starts, as `mk server --join <network>` does: it is public
   * there then, through the relay. Without it the dev server stays local.
   */
  join: Schema.optionalKey(NetworkName),
  /**
   * Makes the dev server (`mk server`, `mk dev`) the login server of the Minekube API on this machine, as `mk server
   * --login-server` does: a game on it can give players one-time codes for `mk login`, as Minekube's hub does.
   */
  loginServer: Schema.optionalKey(Schema.Boolean),
  /**
   * The dev slot `mk server` and `mk dev` use in this project, as `--slot` does and MINEKUBE_DEV_SLOT for every
   * command: each port of the dev setup moves by 100 per slot, and its directories get their own. 0 by default.
   */
  slot: Schema.optionalKey(DevSlotNumber),
  /** The port players join the dev server (`mk server`) at, as `--port` does: the slot's, 25569 in slot 0, by default. */
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  /** Planned: the name of this dev instance, the checkout's folder by default, for its local addresses. */
  name: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u))),
}).annotate({ identifier: "Dev" });

/** A label of a hostname under the network (`arena` for `arena.<network>.<domain>`), or `""` for its bare address. */
const isRouteLabel = (label: string) => label === "" || /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u.test(label);

const Routes = Schema.Record(Schema.String, Selector).check(Schema.makeFilter((routes) => {
  const labels: ReadonlyArray<string> = Record.keys(routes);
  const invalid = Array.findFirst(labels, (label): boolean => !isRouteLabel(label));
  return Option.isNone(invalid) || `${invalid.value} is no hostname label: lowercase letters, digits and -, or "" for the network's own address`;
}));

/**
 * A Maven artifact as `group:artifact:version`, such as `net.luckperms:api:5.5`. Each part starts with a letter or digit,
 * so none of them leaves the folder it names in a repository or in the Minekube home.
 */
export const MavenCoordinate = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.+-]*$/u),
).annotate({ identifier: "MavenCoordinate" });

/**
 * The API of another plugin on the server that the project's bundles call, typed with the platform's: its API jar as
 * the plugin publishes it on Maven, `net.luckperms:api:5.5` from Maven Central, or `{ maven, repository }` from
 * another repository. Every class of that jar is typed; the plugin itself runs on the server.
 */
export const PluginApi = Schema.Union([
  MavenCoordinate,
  Schema.Struct({ maven: MavenCoordinate, repository: Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^https?:\/\/[^\s?#]+[^/\s?#]$/u)) }),
]).annotate({ identifier: "PluginApi" });
export type PluginApi = typeof PluginApi.Type;

/**
 * The version of a platform a project's bundles are built for, as the platform names it: Paper's Minecraft version
 * (`26.3`, `1.21.8`) or Velocity's (`4.3.1`), as PaperMC does, with a build of it if the project pins one; Minestom's
 * release on Maven Central (`2026.12.07a-26.3`), which has no builds. Like Cloudflare's `compatibility_date`: `mk`
 * generates the project's types from that version's API jars, the dev server runs it, `dist/minekube.json` records it
 * with each bundle, and `mk deploy` warns about servers that run another. Without a build, the newest stable build of
 * the version.
 */
export const PlatformRelease = Schema.Struct({
  version: PlatformVersion,
  build: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Opt-in: the APIs of other plugins the bundles call, typed with the platform (`mk types`). */
  plugins: Schema.optionalKey(Schema.Array(PluginApi)),
}).annotate({ identifier: "PlatformRelease" });
export type PlatformRelease = typeof PlatformRelease.Type;

/** A plugin API's coordinate, as `mk` prints it and compares it. */
export const mavenOf = (plugin: PluginApi) => (typeof plugin === "string" ? plugin : plugin.maven);

/** The platforms a project names a version for: those a network's servers run. */
export const versioned = ["paper", "minestom", "velocity"] as const;
export type Versioned = typeof versioned[number];

/** `26.3` or `26.3 build 273`, as `mk` prints a release. */
export const describeRelease = ({ version, build, plugins }: PlatformRelease) =>
  `${build === undefined ? version : `${version} build ${build}`}${plugins === undefined || plugins.length === 0 ? "" : ` with ${Array.join(Array.map(plugins, mavenOf), ", ")}`}`;

/** The platforms' names as people write them. */
export const platformNames: { readonly [P in Platform]: string } = { paper: "Paper", minestom: "Minestom", velocity: "Velocity", client: "the client" };

/** A version of each platform, as the messages that ask for one show it. */
export const exampleVersions: { readonly [P in Versioned]: string } = { paper: "26.3", minestom: "2026.12.07a-26.3", velocity: "4.3.1" };

/**
 * A fixed instance of the project's network: a server that is always there, like a lobby or an SMP world, which
 * `mk deploy` (in the target's network) and `mk dev` ensure. It is created stopped and sleeps until a player's login
 * wakes it; its labels pick the bundles it runs. Rounds and matches are no fixed instances: code ensures them
 * (`Instance.define`).
 */
export const FixedInstance = Schema.Struct({
  platform: InstancePlatform,
  /** The platform's version: the one the project names for it (`paper.version`, `minestom.version`) by default. */
  version: Schema.optionalKey(PlatformVersion),
  resources: Spec.fields.resources,
  class: Spec.fields.class,
  volumes: Spec.fields.volumes,
  startWithin: Spec.fields.startWithin,
  /** Its labels, which pick the bundles it runs; `minekube.com/entry: "true"` makes it where players land. */
  labels: Schema.optionalKey(GrantableLabels),
  /** `onRoute` (the default): a player's login wakes it; `manual`: only `mk instances start` does. */
  wake: Schema.optionalKey(Wake),
}).annotate({ identifier: "FixedInstance" });
export type FixedInstance = typeof FixedInstance.Type;

const isInstanceName = Schema.is(InstanceName);

const FixedInstances = Schema.Record(Schema.String, FixedInstance).check(Schema.makeFilter((instances) => {
  const invalid = Array.findFirst(Record.keys(instances), (name): boolean => !isInstanceName(name));
  return Option.isNone(invalid) || `${invalid.value} is no instance name: lowercase letters, digits and -, at most 63, as a hostname label (${invalid.value}.<network>.<domain>)`;
}));

/** The network's own configuration, for the project that holds its proxy bundles. */
export const NetworkConfig = Schema.Struct({
  /**
   * Planned: where a player who types an address of the network lands, by hostname label, each a selector; `""` is
   * the network's bare address, its entry. Without it the entry is the servers labeled `minekube.com/entry=true`.
   */
  routes: Schema.optionalKey(Routes),
}).annotate({ identifier: "Network" });

/** How the project profiles its bundles (`mk profile`). */
export const Profile = Schema.Struct({
  /**
   * Whether builds write a source map beside each bundle (`<name>.js.map`, in `dist/` and `.minekube/dev/`), which
   * `mk profile fetch` maps the frames of a profile back to the project's TypeScript with. The map is hidden: the
   * bundle has no `sourceMappingURL` comment, so its bytes and revision are the same with or without it, and
   * `mk deploy` uploads the bundle only. True by default.
   */
  sourcemap: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the dev server (`mk server`, `mk dev`) records from its start: a JFR ring of the last minutes, which
   * `mk profile snapshot` saves, as `mk server --profile` does. Off by default: the recording costs a little, and
   * `mk profile start` starts one at any time.
   */
  ring: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Profile" });

export const Config = Schema.Struct({
  /** Required: the bundles the project builds, by name. The name is the file a server runs, `<name>.js`. */
  bundles: Bundles,
  /** Required with a `paper` bundle: the Paper version its bundles are built for, such as `{ version: "26.3" }`. */
  paper: Schema.optionalKey(PlatformRelease),
  /**
   * Required with a `minestom` bundle: the Minestom release its bundles are built for, as Maven Central names it, such
   * as `{ version: "2026.12.07a-26.3" }`.
   */
  minestom: Schema.optionalKey(PlatformRelease),
  /** Required with a `velocity` bundle: the Velocity version its bundles are built for, such as `{ version: "4.3.1" }`. */
  velocity: Schema.optionalKey(PlatformRelease),
  /**
   * The Minekube API `mk deploy` and `dev.join` go to, by its URL, or `local` for the one `mk api` runs. Without it,
   * the API this release was made for, the same for `mk` and the plugin (`mk init` writes it only when another is chosen). MINEKUBE_API and `--api` override it.
   */
  api: Schema.optionalKey(ApiUrl),
  dev: Schema.optionalKey(Dev),
  profile: Schema.optionalKey(Profile),
  network: Schema.optionalKey(NetworkConfig),
  /**
   * The network's fixed instances by name, which `mk deploy` and `mk dev` ensure: created stopped, they wake when a
   * player joins. A changed one is replaced, unless players are on it (`--replace-instances` replaces it anyway).
   */
  instances: Schema.optionalKey(FixedInstances),
  /** Where `mk deploy` rolls the bundles out, by name, like Wrangler's environments. */
  targets: Schema.optionalKey(Schema.Record(Schema.String, Target).check(Schema.makeFilter((targets) => {
    const names: ReadonlyArray<string> = Record.keys(targets);
    const invalid = Array.findFirst(names, (name): boolean => !isTargetName(name));
    return Option.isNone(invalid) || `${invalid.value} is no target name: lowercase letters, digits, - and _`;
  }))),
}).check(Schema.makeFilter((config) => {
  // Maven Central has one jar per Minestom release, and a Minestom server is one program, without plugins beside it.
  if (config.minestom?.build !== undefined) return `minestom.build: a Minestom release has no builds; name it as its version, such as minestom: { version: "${exampleVersions.minestom}" }`;
  if (config.minestom?.plugins !== undefined) return "minestom.plugins: a Minestom server runs no plugins whose APIs to type";
  // A target names bundles the project builds for servers.
  for (const [name, target] of Record.toEntries(config.targets ?? {})) {
    const problem = target.bundles === undefined ? Option.none() : chosenBundlesProblem({ bundles: config.bundles, chosen: target.bundles });
    if (Option.isSome(problem)) return `targets.${name}.bundles: ${problem.value}`;
  }
  // A fixed instance runs the platform version the project names, unless it names its own.
  for (const [name, instance] of Record.toEntries(config.instances ?? {})) {
    if (instance.version !== undefined || config[instance.platform] !== undefined) continue;
    return `instances.${name} runs on ${platformNames[instance.platform]}: name its version, such as version: "${exampleVersions[instance.platform]}", or ${instance.platform}: { version: "${exampleVersions[instance.platform]}" } for the project`;
  }
  // A platform's version belongs to the project, not to each bundle: its bundles share the types in types/<platform>,
  // the one dev server, and the servers a version is deployed to.
  for (const platform of versioned) {
    if (config[platform] !== undefined) continue;
    const bundles = Array.filter(Record.toEntries(config.bundles), ([, bundle]) => bundle.platform === platform);
    if (bundles.length === 0) continue;
    return `${Array.join(Array.map(bundles, ([name]) => name), ", ")} run${bundles.length === 1 ? "s" : ""} on ${platformNames[platform]}: name the version the project is built for, such as ${platform}: { version: "${exampleVersions[platform]}" }`;
  }
  return true;
})).annotate({ identifier: "Config" });

/** The release of `platform` the project names, for a bundle of that platform. */
export const releaseOf: {
  (platform: Platform): (config: Pick<Config, Versioned>) => PlatformRelease | undefined;
  (config: Pick<Config, Versioned>, platform: Platform): PlatformRelease | undefined;
} = dual(2, (config: Pick<Config, Versioned>, platform: Platform): PlatformRelease | undefined => (platform === "client" ? undefined : config[platform]));

/** The platforms the project's bundles run on that it names a version for, with that version. */
export const releases = (config: Config): ReadonlyArray<readonly [Versioned, PlatformRelease]> =>
  Array.flatMap(versioned, (platform) => {
    const release = config[platform];
    return release !== undefined && Array.some(Record.values(config.bundles), (bundle) => bundle.platform === platform) ? [[platform, release] as const] : [];
  });
export type Config = typeof Config.Type;
/** What `minekube()` takes, before it is checked. */
export type Options = typeof Config.Encoded;

export class InvalidConfig extends Schema.TaggedError<InvalidConfig, { readonly brand: unique symbol }>()("InvalidConfig", { reason: Schema.String }) {
  override get message() {
    return `minekube() in vite.config.ts: ${this.reason}`;
  }
}

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/** One line per problem, each with the field it is in: `targets.prod.selector: …`. */
const describe = (issue: SchemaIssue.Issue) =>
  Array.join(Array.map(formatter(issue).issues, ({ path, message }) => {
    const field = Array.join(Array.map(path ?? [], (key) => (typeof key === "object" ? globalThis.String(key.key) : globalThis.String(key))), ".");
    return field === "" ? message : `${field}: ${message}`;
  }), "\n");

const decode = Schema.decodeUnknownEffect(Config);

/** Checks `minekube()`'s options: every problem at once, each named by its field; a key it does not know is one. */
export const decodeConfig = (options: unknown) =>
  decode(options, { errors: "all", onExcessProperty: "error" }).pipe(
    Effect.mapError((error) => InvalidConfig.make({ reason: describe(error.issue) })),
  );

/** Refuses what the configuration has that is planned for deploying: the network's routes. */
export const supportedForDeploy = (config: Config) => refusePlanned("deploy", [["network.routes", Record.size(config.network?.routes ?? {})]]);

/** Refuses what the configuration has that is planned for developing: the dev instance's name. */
export const supportedForDev = (config: Config) => refusePlanned("develop", [["dev.name", config.dev?.name === undefined ? 0 : 1]]);

const Released = Schema.Struct({ minekube: Schema.optional(Schema.Struct({ api: Schema.optional(Schema.String) })) });

/**
 * The API a release was made for, from `minekube.api` in a package.json: a release of Minekube writes it into this
 * package's, from the API its CLI's manifest names, so the plugin and `mk` default to the same one.
 */
export const releasedApi = (manifest: unknown): Option.Option<string> =>
  Option.flatMapNullishOr(Schema.decodeUnknownOption(Released)(manifest), (released) => released.minekube?.api);

/** The API this package was released for; none in a checkout. */
export const builtForApi = releasedApi(packageJson);

/** The Minekube API of a project that names none: the one this package was released for, else the one on this machine. */
export const defaultApi: Effect.Effect<string, EffectConfig.ConfigError> = Option.match(builtForApi, { onNone: () => localApi, onSome: Effect.succeed });

/**
 * The Minekube API the project deploys to: `override` (`--api` or MINEKUBE_API), its own, else the one this package
 * was released for (`defaultApi`); `local` is the one on this machine (`mk api`, in the dev slot MINEKUBE_DEV_SLOT
 * names).
 */
export const apiOf: {
  (override: Option.Option<string>): (config: Config) => Effect.Effect<string, EffectConfig.ConfigError>;
  (config: Config, override: Option.Option<string>): Effect.Effect<string, EffectConfig.ConfigError>;
} = dual(2, (config: Config, override: Option.Option<string>) =>
  Option.match(Option.orElse(override, () => Option.fromUndefinedOr(config.api)), {
    onNone: () => defaultApi,
    onSome: (api) => (api === "local" ? localApi : Effect.succeed(api)),
  }));

export class UnknownTarget extends Schema.TaggedError<UnknownTarget, { readonly brand: unique symbol }>()("UnknownTarget", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/**
 * The target `name` names, or the only one there is: `mk deploy` needs no argument then. Fails naming the targets
 * there are, or how to add one.
 */
export const target = Effect.fn("target")(function* (targets: Config["targets"], name: Option.Option<string>) {
  const all = targets ?? {};
  const list = Array.join(Record.keys(all), ", ");
  if (Option.isSome(name)) {
    const found = all[name.value];
    if (found === undefined) {
      return yield* UnknownTarget.make({ reason: list === "" ? `There is no target ${name.value}: vite.config.ts has none` : `There is no target ${name.value}; vite.config.ts has ${list}` });
    }
    return { name: name.value, ...found };
  }
  const [only, ...others] = Record.toEntries(all);
  if (only === undefined) {
    return yield* UnknownTarget.make({
      reason: `vite.config.ts names no target to deploy to: add one to minekube(), such as targets: { prod: { network: "my-network", selector: "*" } }. See https://minekube.com/games/deploy`,
    });
  }
  if (others.length > 0) return yield* UnknownTarget.make({ reason: `vite.config.ts has the targets ${list}: name one` });
  return { name: only[0], ...only[1] };
});

/** A target's selector as the API takes it: empty for every server. */
export const apiSelector = (selector: string) => (selector === everyServer ? "" : selector);

/**
 * What `mk deploy` and `mk dev` ask the API for each fixed instance: its spec, with the project's platform version
 * unless it names its own, its labels and how it wakes, created stopped.
 */
export const fixedInstances = (config: Config): ReadonlyArray<{ readonly name: string; readonly request: EnsureRequest }> =>
  Array.flatMap(Record.toEntries(config.instances ?? {}), ([name, { platform, version, resources, labels, wake, ...rest }]) => {
    const release = version ?? config[platform]?.version;
    // The configuration's check makes sure there is one.
    if (release === undefined) return [];
    const spec: Spec = { platform, version: release, resources, ...rest };
    return [{
      name,
      request: { spec, initially: "Stopped", ...(labels === undefined ? {} : { labels }), ...(wake === undefined ? {} : { wake }) },
    }];
  });

/**
 * Where `mk dev` ensures the fixed instances: in the network `dev.join` names, at the API `mk server` joins it at
 * (MINEKUBE_API, else the project's, else the one this release was made for); without it, in the dev network on this machine
 * (`mk server --network`), at the local API. Local works as remote: the same instances, the same API.
 */
export const devInstances = (config: Config): Effect.Effect<{ readonly api: string; readonly network: string }, EffectConfig.ConfigError> => {
  const join = config.dev?.join;
  return join === undefined
    ? Effect.map(localApi, (api) => ({ api, network: devNetworkName }))
    : Effect.flatMap(EffectConfig.option(EffectConfig.String("MINEKUBE_API")), (override) => Effect.map(apiOf(config, override), (api) => ({ api, network: join })));
};
