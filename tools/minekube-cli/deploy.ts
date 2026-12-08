/**
 * Versions and deployments (docs/projects.md, "Versionen und Deployments"), named as in Wrangler: a version is the
 * bundles of one build, its id the hash of their contents; a deployment points a target's selector at a version, and
 * every server of the target's network the selector picks runs it. The commands read the targets from the project's
 * `vite.config.ts` and upload exactly what its build left in `dist/`, each bundle checked against `minekube.json`.
 */
import { joinAddress } from "./addresses.ts";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { type Assignment, type Bundle, type BundleSource, type Revision, type Revisions, Revisions as RevisionsSchema, platformLabel, runningVersion, runsVersion, versionLabel } from "@minekube/network/Registry";
import {
  type Config,
  chosenBundlesProblem,
  deployable,
  apiSelector,
  selectorProblem,
  supportedForDeploy,
  supportedTarget as supported,
  target as findTarget,
  UnknownTarget,
} from "@minekube/vite/Config";
import { read, summary } from "@minekube/vite/Manifest";
import { Array, Clock, Console, type Duration, Effect, FileSystem, Option, Path, Record, Schedule, Schema, String } from "effect";
import { accountApi } from "./account.ts";
import { firstTarget, NeedsChoice, NeedsSetup, networkNameOf } from "./deploy-setup.ts";
import { took } from "./steps.ts";
import { commandApi, describedApi } from "./apis.ts";
import { afterDeploy, networkDomain, printNext } from "./next.ts";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Project from "./project.ts";
import { ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { asOwner, localTime, managerClient, membersOf, refused } from "./minekube-api.ts";
import { jsonFlag, logsOnStderr, Output, printJson } from "./output.ts";
import { DeployProgress, type RolloutInstance, rolloutLine } from "./deploy-progress.ts";
import type { InstanceRecord } from "@minekube/network/Instances";

class ChosenBundles extends Schema.TaggedError<ChosenBundles, { readonly brand: unique symbol }>()("ChosenBundles", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

class BundlesLeave extends Schema.TaggedError<BundlesLeave, { readonly brand: unique symbol }>()("BundlesLeave", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

class NoVersion extends Schema.TaggedError<NoVersion, { readonly brand: unique symbol }>()("NoVersion", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A version id, shortened as `mk` prints it. */
const short = (id: string) => String.slice(id, 0, 12);

const rootFlag = Flag.String("root").pipe(
  Flag.withDefault("."),
  Flag.withMetavar("dir"),
  Flag.withDescription("The project: the directory with its vite.config.ts."),
);

const targetFlag = Flag.String("target").pipe(
  Flag.withAlias("t"),
  Flag.withMetavar("target"),
  Flag.optional,
  Flag.withDescription("The target in vite.config.ts; not needed when there is only one."),
);

const targetArgument = Argument.String("target").pipe(
  Argument.optional,
  Argument.withDescription("The target in vite.config.ts; not needed when there is only one."),
);

const noValues: ReadonlyArray<string> = [];

const bundleFlag = Flag.String("bundle").pipe(
  Flag.atLeast(0),
  Flag.withDefault(noValues),
  Flag.withMetavar("name"),
  Flag.withDescription("A bundle to upload, by its name in vite.config.ts. Defaults to the target's bundles, else every bundle that runs on servers."),
);

const selectorFlag = Flag.String("selector").pipe(
  Flag.withMetavar("selector"),
  Flag.optional,
  Flag.withDescription("The servers of the target's network, in place of the target's selector: \"*\" for every server, or a label selector such as channel=canary."),
);

const yesFlag = Flag.Boolean("yes").pipe(
  Flag.withAlias("y"),
  Flag.withDefault(false),
  Flag.withDescription("Deploy even when bundles the selector's servers run now leave them, without asking. Without it mk asks at a terminal and refuses elsewhere."),
);

const messageFlag = Flag.String("message").pipe(
  Flag.withMetavar("text"),
  Flag.optional,
  Flag.withDescription("Describes the version, up to 100 characters. Defaults to the subject of the project's last git commit."),
);

const tagFlag = Flag.String("tag").pipe(
  Flag.withMetavar("tag"),
  Flag.optional,
  Flag.withDescription("Tags the version, up to 25 characters. Defaults to the project's git commit: 12 characters of its hash, and -dirty with uncommitted changes."),
);

const apiFlag = describedApi(
  "The Minekube API: local, a name this build knows such as staging, or a URL. Defaults to api in vite.config.ts, else the API this build was made for (the local one in a checkout).",
);

/** The API the project deploys to: `--api`, MINEKUBE_API, its own `api`, else this build's. */
const apiOf = (config: Config, api: Option.Option<string>) => commandApi(api, { project: Option.fromUndefinedOr(config.api), fallback: "build" });

/**
 * The project in `root` as the commands deploy it: its configuration, refused if it has what is planned for
 * deploying, and the API it deploys to.
 */
const projectAt = Effect.fn("projectAt")(function* (root: string, api: Option.Option<string>) {
  const config = yield* Project.config(root);
  yield* supportedForDeploy(config);
  return { config, api: yield* apiOf(config, api) };
});

/** A target, or the servers of its network `--selector` picks in place of its selector (`chosen`). */
interface Aimed {
  readonly name: string;
  readonly network: string;
  readonly selector: string;
  readonly strictVersions?: boolean;
  readonly chosen: boolean;
}

/** `target` with the selector `--selector` gives it, if any, checked as vite.config.ts checks a target's. */
const aimed = (
  target: { readonly name: string; readonly network: string; readonly selector: string; readonly strictVersions?: boolean },
  selector: Option.Option<string>,
) => {
  if (Option.isNone(selector)) return Effect.succeed<Aimed>({ ...target, chosen: false });
  return Option.match(selectorProblem(selector.value), {
    onNone: () => Effect.succeed<Aimed>({ ...target, selector: selector.value, chosen: true }),
    onSome: (problem) => Effect.fail(UnknownTarget.make({ reason: `--selector: ${problem}` })),
  });
};

/** Where a deployment goes, as `mk` prints it: `prod (every server in play)`, or with --selector the servers alone. */
const where = (target: Pick<Aimed, "name" | "network" | "selector"> & { readonly chosen?: boolean }) => {
  const servers = `${target.selector === "*" ? "every server" : `the servers ${target.selector} picks`} in ${target.network}`;
  return target.chosen === true ? servers : `${target.name} (${servers})`;
};

/** The flags that name `target` again: `--target prod`, and `--selector` when it chose the servers. */
const flagsOf = (target: Aimed) =>
  `--target ${target.name}${target.chosen ? ` --selector ${/^[A-Za-z0-9=,._/-]+$/.test(target.selector) ? target.selector : `'${target.selector}'`}` : ""}`;

/**
 * The bundles to upload by name, with what chose them: `--bundle`, else the target's `bundles`; none when neither
 * names any, for every bundle that runs on servers.
 */
const chosenBundles = (config: Config, flag: ReadonlyArray<string>, target: Option.Option<{ readonly name: string; readonly bundles?: ReadonlyArray<string> }>) => {
  if (flag.length > 0) {
    return Option.match(chosenBundlesProblem({ bundles: config.bundles, chosen: flag }), {
      onNone: () => Effect.succeedSome({ names: flag, by: "--bundle" }),
      onSome: (problem) => Effect.fail(ChosenBundles.make({ reason: `--bundle ${problem}` })),
    });
  }
  return Effect.succeed(Option.flatMap(target, ({ name, bundles }) => (bundles === undefined ? Option.none() : Option.some({ names: bundles, by: `target ${name}` }))));
};

/** The targets of `network` whose selector is `selector`, as the API keeps it. */
const targetsNamed = Effect.fn("targetsNamed")(function* (targets: Config["targets"], network: string, selector: string) {
  const names: string[] = [];
  for (const [name, target] of Record.toEntries(targets ?? {})) {
    if (target.network !== network) continue;
    const normalized = yield* Effect.option(assignedSelector(target.selector));
    if (Option.contains(normalized, selector)) names.push(name);
  }
  return names;
});

const shownSelector = (selector: string) => (selector === "" ? "*" : selector);

/** A target's selector as the API keeps it, normalized, to find its deployment. */
const assignedSelector = (selector: string) =>
  Effect.map(LabelSelector.parse(apiSelector(selector)), LabelSelector.format);


/** The networks `targets` deploy to: the named target's, or every one's. */
const networks = (targets: Config["targets"], name: Option.Option<string>) =>
  Option.isSome(name)
    ? Effect.map(findTarget(targets, name), ({ network }) => [network])
    : Effect.succeed(Array.dedupe(Array.map(Record.values(targets ?? {}), ({ network }) => network)));

/** The one network `targets` upload to: the named target's, or the network all of them share. */
const network = (targets: Config["targets"], name: Option.Option<string>) =>
  Effect.flatMap(networks(targets, name), (all) => {
    const [only, ...others] = all;
    if (only === undefined) return Effect.map(findTarget(targets, name), ({ network }) => network);
    if (others.length > 0) return Effect.fail(UnknownTarget.make({ reason: `The targets of vite.config.ts deploy to ${Array.join(all, ", ")}: name one with --target` }));
    return Effect.succeed(only);
  });

/** The output of `git` in `root`, trimmed, if it is a git repository there. */
const git = (root: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) => spawner.string(ChildProcess.make("git", ["-C", root, ...args], { stdin: "ignore", stderr: "ignore" }))).pipe(
    Effect.map(String.trim),
    Effect.map((output) => (output === "" ? Option.none() : Option.some(output))),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** `text` cut to `max` characters, with an ellipsis where it was longer. */
const fit = (text: string, max: number) => (text.length <= max ? text : `${String.slice(text, 0, max - 1)}…`);

/** The message and tag of a new version: as given, else the project's last commit. */
const description = Effect.fn("description")(function* (root: string, message: Option.Option<string>, tag: Option.Option<string>) {
  const subject = yield* git(root, ["log", "-1", "--format=%s"]);
  // The commit alone, never a tag before it (`--exclude`), so the tag fits: 12 characters of hash and `-dirty`.
  const commit = yield* git(root, ["describe", "--always", "--dirty", "--abbrev=12", "--exclude=*"]);
  const given = {
    message: Option.isSome(message) ? message : Option.map(subject, (text) => fit(text, 100)),
    tag: Option.isSome(tag) ? tag : commit,
  };
  return {
    ...Option.match(given.message, { onNone: () => ({}), onSome: (text) => ({ message: text }) }),
    ...Option.match(given.tag, { onNone: () => ({}), onSome: (text) => ({ tag: text }) }),
  };
});

/**
 * Builds the project in `root` as `mk build` does, for the API `api` it goes to, and reads back what the build left in `dist/`: the targets, and the
 * bundles a network runs, each checked against its SHA-256 in `minekube.json`: those `chosen` names, else all of them.
 * Client bundles stay on this machine.
 */
const built = Effect.fn("built")(function* (root: string, api: string, chosen: Option.Option<{ readonly names: ReadonlyArray<string>; readonly by: string }>) {
  const { outDir } = yield* Project.build(root, Option.some(api));
  const path = yield* Path.Path;
  const { manifest, sources } = yield* read(outDir);
  const servers = Array.filter(sources, (bundle) => deployable(bundle.platform));
  const client = Array.filter(sources, (bundle) => !deployable(bundle.platform));
  const built = `Built ${summary(sources)} into ${path.relative(process.cwd(), outDir) || "."}`;
  const server = Option.match(chosen, { onNone: () => servers, onSome: ({ names }) => Array.filter(servers, (bundle) => Array.contains(names, bundle.name)) });
  const left = Array.filter(servers, (bundle) => !Array.contains(server, bundle));
  const notes = [
    ...(client.length > 0 ? [`Not uploaded: ${summary(client)}, which runs in clients, not on a network's servers`] : []),
    ...(Option.isSome(chosen) && left.length > 0 ? [`Not uploaded: ${summary(left)}, which ${chosen.value.by} leaves out`] : []),
  ];
  if (server.length === 0) return yield* NoVersion.make({ reason: Array.join([...notes, "No bundle to upload: vite.config.ts names only client bundles"], "\n") });
  const bundles = Array.flatMap(server, ({ name, platform, source, version }) =>
    deployable(platform) ? [{ name, platform, source, ...(version === undefined ? {} : { version }) } satisfies BundleSource] : []);
  return { manifest, bundles, uploaded: summary(server), built, notes };
});

const strictFlag = Flag.Boolean("strict-versions").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Refuse to deploy while a server the target picks runs another version of a bundle's platform than the bundle was built for (paper.version, minestom.version, velocity.version); " +
      "without it mk only warns. Or strictVersions: true on the target.",
  ),
);

class OtherVersions extends Schema.TaggedError<OtherVersions, { readonly brand: unique symbol }>()("OtherVersions", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A bundle as the version check sees it: its platform and the version it was built for, if it names one. */
type Versioned = Pick<Bundle, "name" | "platform" | "version">;

/**
 * The servers `target` picks that run another version of a bundle's platform than the bundle was built for, by the
 * system labels the API gives them (`minekube.com/platform`, `/version`), each with the bundles it concerns.
 * Servers that say no version, and bundles uploaded without one, are not compared.
 */
const otherVersions = Effect.fn("otherVersions")(function* (api: string, target: { readonly network: string; readonly selector: string }, bundles: ReadonlyArray<Versioned>) {
  const client = yield* managerClient(api);
  const selector = apiSelector(target.selector);
  const query = selector === "" ? {} : { selector: yield* LabelSelector.parse(selector) };
  const instances = yield* Effect.map(refused(client.instances.list({ params: { network: target.network }, query })), membersOf);
  return Array.flatMap(instances, (instance) => {
    const platform = instance.labels[platformLabel];
    const running = instance.labels[versionLabel];
    if (platform === undefined || running === undefined) return [];
    const concerned = Array.filter(bundles, (bundle) => bundle.platform === platform && bundle.version !== undefined && !runsVersion(running, bundle.version));
    return concerned.length === 0 ? [] : [{ instance, platform, running: runningVersion(running), concerned }];
  });
});

/**
 * Says which servers of `target` run another platform version than `bundles` were built for, before they are deployed
 * there; refuses then if `strict`. A warning by default: a platform's API rarely breaks between versions, and a network
 * that updates its servers one by one deploys in between.
 */
const checkVersions = Effect.fn("checkVersions")(function* (
  api: string,
  target: { readonly name: string; readonly network: string; readonly selector: string; readonly strictVersions?: boolean },
  bundles: ReadonlyArray<Versioned>,
  flag: boolean,
  refused: "Not deployed" | "Not rolled back" = "Not deployed",
) {
  const found = yield* otherVersions(api, target, bundles);
  if (found.length === 0) return;
  const lines = Array.map(found, ({ instance, platform, running, concerned }) =>
    `  ${String.slice(instance.id, 0, 12)}  ${instance.online ? "online " : "offline"}  ${platform} ${running}: ${Array.join(Array.map(concerned, ({ name, version }) => `${name} is built for ${version}`), ", ")}`);
  const head = `${found.length === 1 ? "A server" : `${found.length} servers`} of ${where(target)} ${found.length === 1 ? "runs" : "run"} another platform version than the bundles were built for:`;
  if (flag || target.strictVersions === true) {
    return yield* OtherVersions.make({ reason: Array.join([head, ...lines, `${refused} (strict versions). Build for their version, or update them first.`], "\n") });
  }
  yield* Console.error(Array.join([`Warning: ${head}`, ...lines, "They get the bundles anyway and their connectors warn; --strict-versions refuses instead."], "\n"));
});

/** A bundle of a version as `mk` lists it: `arena (paper 26.3)`. */
const bundleOf = ({ name, platform, version }: Versioned) => `${name} (${platform}${version === undefined ? "" : ` ${version}`})`;

const versionOf = (revision: Revision) => `${short(revision.id)}: ${Array.join(Array.map(revision.bundles, bundleOf), ", ")}`;

/** The version of `network` whose id starts with `ref`, however old. */
const revisionOf = Effect.fn("revisionOf")(function* (api: string, network: string, ref: string) {
  const client = yield* managerClient(api);
  return yield* refused(client.admin.revision({ params: { revision: ref }, query: { network } }));
});

/** A bundle as a deployment gives it to a server: by its name, for its platform. */
const sameBundle = (a: { readonly name: string; readonly platform: string }) => (b: { readonly name: string; readonly platform: string }) => a.name === b.name && a.platform === b.platform;

/** Each deployment of `network` with the bundles of its version: among the newest the API lists, else asked for. */
const deploymentsIn = Effect.fn("deploymentsIn")(function* (api: string, network: string) {
  const client = yield* managerClient(api);
  const { assignments, revisions } = yield* refused(client.admin.revisions({ query: { network } }));
  return yield* Effect.forEach(assignments, (assignment) =>
    Effect.map(
      Option.match(Array.findFirst(revisions, (revision) => revision.id === assignment.revision), {
        onSome: Effect.succeed,
        onNone: () => revisionOf(api, network, assignment.revision),
      }),
      (revision) => ({ assignment, revision }),
    ), { concurrency: 1 });
});

/**
 * What a selector getting a version changes, said before it does: with `--selector` on another selector than the
 * target's own, the deployment it replaces, whatever made it; and each bundle the selector's servers run now that the
 * new version leaves out, which a terminal confirms and `--yes` allows, and which is refused anywhere else.
 */
/**
 * What a deploy does when bundles leave the servers: `ask` a person at a terminal (and refuse anywhere else), `yes`
 * take them off (`--yes`, or a view that showed them first), or `refuse`.
 */
export type Leaving = "ask" | "yes" | "refuse";

const beforeAssigning = Effect.fn("beforeAssigning")(function* (given: {
  readonly api: string;
  readonly targets: Config["targets"];
  readonly own: string;
  readonly target: Aimed;
  readonly bundles: ReadonlyArray<Pick<Bundle, "name" | "platform" | "version">>;
  readonly leaving: Leaving;
}) {
  const { api, targets, target } = given;
  const selector = yield* assignedSelector(target.selector);
  const deployments = yield* deploymentsIn(api, target.network);
  const current = Array.findFirst(deployments, ({ assignment }) => assignment.selector === selector);
  if (Option.isNone(current)) return;
  const { assignment } = current.value;
  if (target.chosen && selector !== (yield* assignedSelector(given.own))) {
    const owners = yield* targetsNamed(targets, target.network, selector);
    const of = owners.length === 0 ? "" : `, the deployment of target ${Array.join(owners, ", ")}`;
    yield* Console.error(`Warning: ${target.selector} has a deployment already: this replaces version ${short(assignment.revision)} (deployed ${localTime(assignment.at)} by ${assignment.by})${of}.`);
  }
  const said = leavingOf({ selector, target, deployments, current: current.value, bundles: given.bundles });
  if (Option.isNone(said)) return;
  const { head, lines, count } = said.value;
  if (given.leaving === "yes") return yield* Console.error(Array.join([`Warning: ${head}`, ...lines], "\n"));
  const output = yield* Output;
  if (given.leaving === "refuse" || !output.interactive) {
    return yield* BundlesLeave.make({ reason: Array.join([head, ...lines, "Deploy them too (--bundle, or the target's bundles), or --yes to take them off those servers."], "\n") });
  }
  yield* Console.error(Array.join([head, ...lines], "\n"));
  const go = yield* Prompt.Confirm({ message: `Take ${count === 1 ? "it" : "them"} off those servers?`, initial: false });
  if (!go) return yield* BundlesLeave.make({ reason: "Not deployed: nothing changed." });
});

/**
 * The bundles of the version `selector` runs now (`current`) that `bundles` leave out, as a head line and one line
 * each, with whether another deployment keeps it on those servers; none when every one stays.
 */
const leavingOf = (given: {
  readonly selector: string;
  readonly target: Aimed;
  readonly deployments: ReadonlyArray<{ readonly assignment: Assignment; readonly revision: Revision }>;
  readonly current: { readonly revision: Revision };
  readonly bundles: ReadonlyArray<{ readonly name: string; readonly platform: string }>;
}) => {
  const { selector, target, deployments } = given;
  const revision = given.current.revision;
  const leaving = Array.filter(revision.bundles, (bundle) => !Array.some(given.bundles, sameBundle(bundle)));
  if (leaving.length === 0) return Option.none();
  const servers = `every server ${shownSelector(selector)} picks in ${target.network}`;
  const lines = Array.map(leaving, (bundle) => {
    const others = Array.filter(deployments, (other) => other.assignment.selector !== selector && Array.some(other.revision.bundles, sameBundle(bundle)));
    const kept = others.length === 0
      ? "no other deployment gives it to them"
      : `those ${Array.join(Array.map(others, (other) => shownSelector(other.assignment.selector)), " or ")} ${others.length === 1 ? "picks" : "pick"} keep it from there`;
    return `  ${bundleOf(bundle)} leaves ${servers} (${kept})`;
  });
  const head = `${leaving.length === 1 ? "A bundle" : `${leaving.length} bundles`} of version ${short(revision.id)}, which runs there now, ${leaving.length === 1 ? "is" : "are"} not in this one:`;
  return Option.some({ head, lines, count: leaving.length });
};

/** Points `target`'s selector at the version `id`, whole or as `mk` prints it. */
const assign = Effect.fn("assign")(function* (api: string, target: { readonly network: string; readonly selector: string }, id: string) {
  const client = yield* managerClient(api);
  return yield* refused(client.admin.publish({ payload: { network: target.network, selector: apiSelector(target.selector), revision: id } }));
});

/** What `deployProject` takes: the flags of `mk deploy`, how it treats bundles that leave, and where its steps go. */
export interface DeployOptions {
  readonly root: string;
  readonly target: Option.Option<string>;
  readonly bundle: ReadonlyArray<string>;
  readonly selector: Option.Option<string>;
  readonly message: Option.Option<string>;
  readonly tag: Option.Option<string>;
  readonly api: Option.Option<string>;
  readonly strict: boolean;
  readonly replaceInstances: boolean;
  readonly leaving: Leaving;
  readonly progress: (step: DeployProgress) => Effect.Effect<void>;
}

/**
 * The deploy of `mk deploy`, for every caller: builds the project, checks the platform versions and what leaves the
 * servers, ensures the fixed instances, and uploads the version and points the target at it, each step told to
 * `progress` as it ends (`built`, `deployed`). It returns where it went, so a caller can follow the rollout.
 */
export const deployProject = Effect.fn("deployProject")(function* (options: DeployOptions) {
  const { config: project, api: at } = yield* projectAt(options.root, options.api);
  const named = yield* Effect.flatMap(findTarget(project.targets, options.target), supported);
  const target = yield* aimed(named, options.selector);
  const chosen = yield* chosenBundles(project, options.bundle, Option.some(named));
  const path = yield* Path.Path;
  const start = yield* Clock.currentTimeMillis;
  const { bundles, uploaded, built: builtLine, notes } = yield* built(options.root, at, chosen);
  const builtAt = yield* Clock.currentTimeMillis;
  yield* options.progress({ _tag: "DeployProgress", target: named.name, step: "built", text: builtLine, millis: builtAt - start });
  yield* Effect.forEach(notes, (note) => Console.log(note), { concurrency: 1, discard: true });
  yield* checkVersions(at, target, bundles, options.strict);
  yield* beforeAssigning({ api: at, targets: project.targets, own: named.selector, target, bundles, leaving: options.leaving });
  // The fixed instances first: each that can be is ensured, and a refusal of any (players on one, say) then fails
  // the deploy before it publishes, so the deployment stays as it was.
  yield* ensureFixed(at, target.network, project, options.replaceInstances);
  const described = yield* description(path.resolve(options.root), options.message, options.tag);
  const client = yield* managerClient(at);
  const version = yield* refused(client.admin.publish({
    payload: { network: target.network, selector: apiSelector(target.selector), bundles, ...described },
  }));
  const joins = joinAddress({ network: target.network, domain: yield* networkDomain(at), api: at });
  const deployedAt = yield* Clock.currentTimeMillis;
  yield* options.progress({
    _tag: "DeployProgress",
    target: named.name,
    step: "deployed",
    text: `Deployed version ${short(version.id)} to ${where(target)}: ${uploaded}`,
    millis: deployedAt - builtAt,
    version: short(version.id),
    joins,
  });
  return { api: at, target, name: named.name, version, joins };
});

/** The digests of `version` an instance of `platform` gets, or all of them when it says no platform. */
const digestsFor = (version: Revision, platform: string | undefined) =>
  Array.map(Array.filter(version.bundles, (bundle) => platform === undefined || bundle.platform === platform), (bundle) => bundle.digest);

/** How far `record` is with `version`: it runs every bundle of it for its platform, swaps them in, or sleeps. */
export const rolloutState = ({ record, version }: { readonly record: InstanceRecord; readonly version: Revision }): RolloutInstance => {
  const name = record._tag === "Managed" ? record.name : String.slice(record.member.id, 0, 8);
  const wanted = digestsFor(version, record.member?.labels[platformLabel]);
  const runs = wanted.length > 0 && Array.every(wanted, (digest) => Array.contains(record.bundles ?? [], digest));
  if (runs) return { name, state: "runs" };
  const asleep = record._tag === "Managed" && record.member === undefined && (record.phase === "Stopped" || record.desired === "Stopped");
  return { name, state: asleep ? "sleeping" : "swapping" };
};

/**
 * Follows the servers `target` picks until each runs `version` or sleeps (a login wakes it with it), telling
 * `progress` each time that changes, and `done` at the end; after `within` it says which still swap and stops.
 */
export const followRollout = Effect.fn("followRollout")(function* (given: {
  readonly api: string;
  readonly target: { readonly network: string; readonly selector: string };
  readonly name: string;
  readonly version: Revision;
  readonly joins: string;
  readonly within: Duration.Input;
  readonly progress: (step: DeployProgress) => Effect.Effect<void>;
}) {
  const client = yield* managerClient(given.api);
  const selector = apiSelector(given.target.selector);
  const query = selector === "" ? {} : { selector: yield* LabelSelector.parse(selector) };
  const start = yield* Clock.currentTimeMillis;
  let last = "";
  const step = Effect.gen(function* () {
    const list = yield* refused(client.instances.list({ params: { network: given.target.network }, query }));
    const instances = Array.map(list.instances, (record) => rolloutState({ record, version: given.version }));
    const line = rolloutLine(instances);
    const now = yield* Clock.currentTimeMillis;
    if (line !== last) yield* given.progress({ _tag: "DeployProgress", target: given.name, step: "rollout", text: line, millis: now - start, instances });
    last = line;
    return Array.every(instances, (instance) => instance.state !== "swapping");
  });
  const finished = yield* step.pipe(
    Effect.repeat({ schedule: Schedule.spaced("1 second"), until: (done) => done }),
    Effect.timeoutOption(given.within),
  );
  const now = yield* Clock.currentTimeMillis;
  yield* given.progress({
    _tag: "DeployProgress",
    target: given.name,
    step: "done",
    text: Option.isSome(finished) ? `Online: players join ${given.joins}` : `Still swapping it in after ${took(now - start)}: mk instances list shows each server`,
    millis: now - start,
    version: short(given.version.id),
    joins: given.joins,
  });
});

/** Follows the rollout of `version` (an id or its start) on the project's target, as `followRollout` does. */
export const rolloutOf = Effect.fn("rolloutOf")(function* (given: {
  readonly root: string;
  readonly version: string;
  readonly within: Duration.Input;
  readonly progress: (step: DeployProgress) => Effect.Effect<void>;
}) {
  const { config, api } = yield* projectAt(given.root, Option.none());
  const named = yield* Effect.flatMap(findTarget(config.targets, Option.none()), supported);
  const target = yield* aimed(named, Option.none());
  const version = yield* revisionOf(api, target.network, given.version);
  const joins = joinAddress({ network: target.network, domain: yield* networkDomain(api), api });
  yield* followRollout({ api, target, name: named.name, version, joins, within: given.within, progress: given.progress });
});

/**
 * Why `target` of the project in `root` cannot be deployed to, as `NeedsSetup` says it: `noTarget` where it names
 * none, else its network missing at `api` or another account's; with the networks the account owns, and one to create
 * named after the project where it may create one.
 */
const setupFor = Effect.fn("setupFor")(function* (given: {
  readonly root: string;
  readonly api: string;
  readonly why: "noTarget" | "noNetwork" | "notYours";
  readonly target: string;
  readonly network: Option.Option<string>;
  readonly reason: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fs.readFileString(path.join(path.resolve(given.root), "vite.config.ts"));
  const local = ["localhost", "127.0.0.1"].includes(new URL(given.api).hostname);
  const account = yield* Effect.option(accountApi(given.api));
  // The local API's admin is mk itself: it needs no account to deploy to a network there.
  if (Option.isNone(account) && !local) {
    return yield* NeedsSetup.make({ setup: { why: "loggedOut", api: given.api, target: given.target, network: Option.getOrNull(given.network), owned: [], create: null, reason: null, source } });
  }
  const owned = Option.isNone(account) ? [] : yield* Effect.orElseSucceed(refused(account.value.account.networks()), () => []);
  const wanted = given.why === "noTarget" ? networkNameOf(path.basename(path.resolve(given.root))) : Option.getOrElse(given.network, () => "");
  const create = given.why === "notYours" || Array.contains(owned, wanted) ? null : wanted;
  return yield* NeedsSetup.make({
    setup: { why: given.why, api: given.api, target: given.target, network: Option.getOrNull(given.network), owned, create, reason: Option.getOrNull(given.reason), source },
  });
});

/**
 * Creates the network `network` at `api` as the logged-in account (`mk network create`), with what the API says of
 * its hosting. Not at the local API without a login: its admin, mk, deploys to a network without creating it.
 */
export const createNetwork = Effect.fn("createNetwork")(function* (api: string, network: string) {
  const account = yield* Effect.option(accountApi(api));
  if (["localhost", "127.0.0.1"].includes(new URL(api).hostname) && Option.isNone(account)) return { created: false, hosting: Option.none<string>() };
  const client = Option.isSome(account) ? account.value : yield* accountApi(api);
  const created = yield* refused(client.account.create({ payload: { network } }));
  return { created: true, hosting: Option.map(Option.fromUndefinedOr(created.hosting), ({ reason }) => reason) };
});

/**
 * What `d` would deploy, said before it does: the target, where it goes, the API, the commit it records, the bundles
 * it uploads, and each bundle the target's servers run now that the deploy takes off them. Where it cannot go yet it
 * fails with what would fix it: `NeedsSetup` (no target, the network missing or another's, no login), or
 * `NeedsChoice` among several targets when `name` names none.
 */
export const deployPlan = Effect.fn("deployPlan")(function* (root: string, name: Option.Option<string> = Option.none()) {
  const { config, api } = yield* projectAt(root, Option.none());
  const targets = Record.toEntries(config.targets ?? {});
  if (targets.length === 0) {
    return yield* setupFor({ root, api, why: "noTarget", target: firstTarget.name, network: Option.none(), reason: Option.none() });
  }
  if (Option.isNone(name) && targets.length > 1) {
    // Each by its servers only (`chosen`): the panel shows its name beside them.
    return yield* NeedsChoice.make({ targets: Array.map(targets, ([target, { network, selector }]) => ({ name: target, where: where({ name: target, network, selector, chosen: true }) })) });
  }
  const named = yield* Effect.flatMap(findTarget(config.targets, name), supported);
  const target = yield* aimed(named, Option.none());
  const chosen = yield* chosenBundles(config, [], Option.some(named));
  const names = Option.match(chosen, {
    onNone: () => Array.filter(Record.keys(config.bundles), (name) => deployable(config.bundles[name]?.platform ?? "client")),
    onSome: ({ names }) => names,
  });
  const commit = yield* git(root, ["describe", "--always", "--dirty", "--abbrev=12", "--exclude=*"]);
  // What leaves, by the bundles' names and platforms: the build that would say more has not run yet.
  const bundles = Array.flatMap(names, (name) => Option.toArray(Option.map(Option.fromUndefinedOr(config.bundles[name]), ({ platform }) => ({ name, platform }))));
  const selector = yield* assignedSelector(target.selector);
  const deployments = yield* deploymentsIn(api, target.network).pipe(
    Effect.catchTags({
      // The API answers 404 for a network that does not exist, and 403 for another account's.
      ApiRefused: (refusal) =>
        refusal.status === 404 || refusal.status === 403
          ? setupFor({ root, api, why: refusal.status === 404 ? "noNetwork" : "notYours", target: named.name, network: Option.some(target.network), reason: Option.some(refusal.reason) })
          : Effect.succeed([]),
      NotLoggedIn: () => setupFor({ root, api, why: "noNetwork", target: named.name, network: Option.some(target.network), reason: Option.none() }),
    }),
    Effect.orElseSucceed(() => []),
  );
  const current = Array.findFirst(deployments, ({ assignment }) => assignment.selector === selector);
  const leaving = Option.flatMap(current, (value) => leavingOf({ selector, target, deployments, current: value, bundles }));
  return {
    target: named.name,
    where: where({ ...target, chosen: false }),
    api,
    commit: Option.getOrElse(commit, () => "no git commit"),
    bundles: names,
    leaving: Option.match(leaving, { onNone: () => [], onSome: ({ head, lines }) => [head, ...Array.map(lines, String.trim)] }),
  };
});

/** A version as `v` lists it: its id as mk prints it, when and by whom, what it holds, and whether the target runs it. */
export interface ListedVersion {
  readonly id: string;
  readonly at: number;
  readonly by: string;
  readonly about: string;
  readonly live: boolean;
}

/** The newest versions of the project's target, newest first, the one its selector runs marked `live`. */
export const versionsPlan = Effect.fn("versionsPlan")(function* (root: string) {
  const { config, api } = yield* projectAt(root, Option.none());
  const named = yield* Effect.flatMap(findTarget(config.targets, Option.none()), supported);
  const target = yield* aimed(named, Option.none());
  const selector = yield* assignedSelector(target.selector);
  const client = yield* managerClient(api);
  const { assignments, revisions } = yield* refused(client.admin.revisions({ query: { network: target.network } }));
  const live = Option.map(Array.findFirst(assignments, (assignment) => assignment.selector === selector), ({ revision }) => revision);
  const versions = Array.map(revisions, (revision): ListedVersion => ({
    id: short(revision.id),
    at: revision.createdAt,
    by: revision.by,
    about: describeVersion(revision),
    live: Option.contains(live, revision.id),
  }));
  return { target: named.name, where: where({ ...target, chosen: false }), versions };
});

/**
 * Points the project's target back at `version` (as `mk rollback <version>`), told to `progress` as `rolledBack`,
 * and returns where, so a caller can follow the rollout.
 */
export const rollbackProject = Effect.fn("rollbackProject")(function* (given: {
  readonly root: string;
  readonly version: string;
  readonly progress: (step: DeployProgress) => Effect.Effect<void>;
}) {
  const { config, api } = yield* projectAt(given.root, Option.none());
  const named = yield* Effect.flatMap(findTarget(config.targets, Option.none()), supported);
  const target = yield* aimed(named, Option.none());
  const goingTo = yield* revisionOf(api, target.network, given.version);
  yield* checkVersions(api, target, goingTo.bundles, false, "Not rolled back");
  const client = yield* managerClient(api);
  const deployed = yield* refused(client.admin.rollback({ payload: { network: target.network, selector: apiSelector(target.selector), revision: goingTo.id } }));
  const joins = joinAddress({ network: target.network, domain: yield* networkDomain(api), api });
  yield* given.progress({ _tag: "DeployProgress", target: named.name, step: "rolledBack", text: `Rolled ${where(target)} back to version ${versionOf(deployed)}`, version: short(deployed.id), joins });
  return { api, target, name: named.name, version: deployed, joins };
});

export const deployCommand = Command.make("deploy", {
  target: targetArgument,
  root: rootFlag,
  bundle: bundleFlag,
  selector: selectorFlag,
  message: messageFlag,
  tag: tagFlag,
  api: apiFlag,
  strict: strictFlag,
  replaceInstances: replaceInstancesFlag,
  yes: yesFlag,
  json: jsonFlag.pipe(Flag.withDescription("Print each step as a line of JSON (DeployProgress: built, then deployed), and every other line on stderr.")),
}, ({ target: name, root, bundle, selector, message, tag, api, strict, replaceInstances, yes, json }) =>
  Effect.gen(function* () {
    const options = { root, target: name, bundle, selector, message, tag, api, strict, replaceInstances, leaving: yes ? "yes" as const : "ask" as const };
    if (json) {
      const out = yield* Console.Console;
      const line = Schema.encodeEffect(Schema.fromJsonString(DeployProgress));
      return yield* deployProject({ ...options, progress: (step) => Effect.orDie(Effect.flatMap(line(step), (encoded) => Effect.sync(() => out.log(encoded)))) }).pipe(
        Effect.updateService(Console.Console, logsOnStderr),
        Effect.asVoid,
      );
    }
    const deployed = yield* deployProject({ ...options, progress: (step) => Console.log(step.text) });
    yield* Console.log(`Players join ${deployed.joins}`);
    yield* printNext(afterDeploy);
  })
).pipe(
  Command.withShortDescription("Build, upload and deploy the project to a target"),
  Command.withDescription(
    "Build the project as mk build does, upload what dist/ holds as a version of the target's network, and deploy it to the target: " +
      "every server its selector picks gets the bundles of its platform from the API and swaps them in, players connected. " +
      "The version holds the target's bundles (bundles on the target), or those --bundle names, else every bundle that runs on servers; --selector picks other servers of the network. " +
      "When a bundle the selector's servers run now is not in it, mk names it and asks first, and refuses without --yes where it cannot ask.\n\n" +
      "First it ensures the fixed instances of vite.config.ts in the target's network: a new one is created stopped, a changed one replaced, unless players are on it.\n\n" +
      asOwner,
  ),
  Command.withExamples([
    { command: "mk deploy", description: "Deploy to the only target in vite.config.ts" },
    { command: "mk deploy prod --message \"New map\"", description: "Deploy to the target prod, with a message for the version" },
    { command: "mk deploy prod --bundle arena --selector game=arena", description: "Deploy only the bundle arena, to the servers labeled game=arena in prod's network" },
  ]),
);

const upload = Command.make("upload", { target: targetFlag, root: rootFlag, bundle: bundleFlag, message: messageFlag, tag: tagFlag, api: apiFlag }, ({ target: name, root, bundle, message, tag, api }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const into = yield* network(project.targets, name);
    // The target's bundles, when there is one target to take them from: the one named, or the only one.
    const target = yield* Effect.option(findTarget(project.targets, name));
    const chosen = yield* chosenBundles(project, bundle, target);
    const path = yield* Path.Path;
    const { bundles, uploaded } = yield* built(root, at, chosen);
    const described = yield* description(path.resolve(root), message, tag);
    const client = yield* managerClient(at);
    const version = yield* refused(client.admin.publish({ payload: { network: into, bundles, ...described } }));
    yield* Console.log(`Uploaded version ${short(version.id)} to ${into}: ${uploaded}. No server runs it until mk versions deploy ${short(version.id)}.`);
  })
).pipe(
  Command.withShortDescription("Upload a version without deploying it"),
  Command.withDescription(
    "Build the project and upload what dist/ holds as a version of the target's network, without deploying it: mk versions deploy deploys it later. " +
      "The version holds the target's bundles (bundles on the target), or those --bundle names, else every bundle that runs on servers.",
  ),
);

/** `(target prod)` for a deployment one of `targets` makes, as `mk` lists it. */
const targetsAt = Effect.fn("targetsAt")(function* (targets: Config["targets"], network: string, selector: string) {
  const names = yield* targetsNamed(targets, network, selector);
  return names.length === 0 ? "" : `  (target ${Array.join(names, ", ")})`;
});

const describeVersion = (revision: Revision) =>
  Array.join([
    Array.join(Array.map(revision.bundles, bundleOf), ", "),
    ...(revision.message === undefined ? [] : [`"${revision.message}"`]),
    ...(revision.tag === undefined ? [] : [revision.tag]),
  ], "  ");

/** What runs where in each of `targets`' networks, and its versions. */
const listing = Effect.fn("listing")(function* (root: string, name: Option.Option<string>, api: Option.Option<string>) {
  const project = yield* Project.config(root);
  const all = yield* networks(project.targets, name);
  if (all.length === 0) yield* findTarget(project.targets, name);
  const at = yield* apiOf(project, api);
  const client = yield* managerClient(at);
  return yield* Effect.forEach(all, (network) =>
    Effect.map(refused(client.admin.revisions({ query: { network } })), (revisions): readonly [string, Revisions] => [network, revisions]), { concurrency: 1 })
    .pipe(Effect.map((listed) => ({ targets: project.targets, listed })));
});

const deploymentLine = Effect.fn("deploymentLine")(function* (targets: Config["targets"], network: string, deployment: Assignment) {
  const previous = deployment.previous === undefined ? "" : `, before ${short(deployment.previous)}`;
  return `  ${String.padEnd(shownSelector(deployment.selector), 24)}  ${short(deployment.revision)}  since ${localTime(deployment.at)} by ${deployment.by}${previous}${yield* targetsAt(targets, network, deployment.selector)}`;
});

const fullFlag = Flag.Boolean("full").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Shows each version's whole id rather than its first 12 characters, for a version that shares them with another."),
);

/** `--json` of versions list and deployments list: each network's versions and deployments, as the API answers them. */
const ListedJson = Schema.Record(Schema.String, RevisionsSchema);

const listVersions = Command.make("list", { target: targetFlag, root: rootFlag, api: apiFlag, full: fullFlag, json: jsonFlag }, ({ target, root, api, full, json }) =>
  Effect.gen(function* () {
    const id = full ? (revision: Revision) => revision.id : (revision: Revision) => short(revision.id);
    const { listed } = yield* listing(root, target, api);
    if (json) return yield* printJson(ListedJson)(Record.fromEntries(listed));
    for (const [network, { assignments, revisions }] of listed) {
      if (revisions.length === 0) {
        yield* Console.log(`${network} has no versions yet: mk deploy uploads one`);
        continue;
      }
      yield* Console.log(`Versions in ${network}, newest first:`);
      for (const revision of revisions) {
        const running = Array.filter(assignments, (assignment) => assignment.revision === revision.id);
        const at = running.length === 0 ? "" : `  <- ${Array.join(Array.map(running, ({ selector }) => shownSelector(selector)), ", ")}`;
        yield* Console.log(`  ${id(revision)}  ${localTime(revision.createdAt)} by ${revision.by}  ${describeVersion(revision)}${at}`);
      }
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List the newest versions and where they run"),
  Command.withDescription(`List the 50 newest versions of the targets' networks, with the selectors that run them.\n\n${asOwner}`),
);

const deployVersion = Command.make("deploy", {
  version: Argument.String("version").pipe(Argument.withDescription("The version: its id, or the first 12 or more characters of it, as mk versions list shows them.")),
  target: targetFlag,
  selector: selectorFlag,
  root: rootFlag,
  api: apiFlag,
  strict: strictFlag,
  yes: yesFlag,
}, ({ version, target: name, selector, root, api, strict, yes }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const found = yield* Effect.flatMap(findTarget(project.targets, name), supported);
    const target = yield* aimed(found, selector);
    // The version's bundles, however old, to compare before the API assigns it.
    const named = yield* revisionOf(at, target.network, version);
    yield* checkVersions(at, target, named.bundles, strict);
    yield* beforeAssigning({ api: at, targets: project.targets, own: found.selector, target, bundles: named.bundles, leaving: yes ? "yes" : "ask" });
    const deployed = yield* assign(at, target, named.id);
    yield* Console.log(`Deployed version ${versionOf(deployed)} to ${where(target)}`);
  })
).pipe(
  Command.withShortDescription("Deploy an uploaded version to a target"),
  Command.withDescription(
    "Deploy a version uploaded before to a target: every server its selector picks, or --selector's, swaps it in, players connected. " +
      "When a bundle those servers run now is not in it, mk names it and asks first, and refuses without --yes where it cannot ask.",
  ),
);

export const versionsCommand = Command.make("versions").pipe(
  Command.withShortDescription("Upload, list and deploy versions of the project"),
  Command.withDescription("The versions of a project in its targets' networks: the bundles of one build each, named by the hash of their contents."),
  Command.withSubcommands([upload, listVersions, deployVersion]),
);

const listDeployments = Command.make("list", { target: targetFlag, root: rootFlag, api: apiFlag, json: jsonFlag }, ({ target, root, api, json }) =>
  Effect.gen(function* () {
    const { targets, listed } = yield* listing(root, target, api);
    if (json) return yield* printJson(ListedJson)(Record.fromEntries(listed));
    for (const [network, { assignments }] of listed) {
      if (assignments.length === 0) {
        yield* Console.log(`${network} runs nothing: mk deploy deploys a version`);
        continue;
      }
      yield* Console.log(`Deployments in ${network}, newest first: selector, version, since, by`);
      for (const deployment of assignments) {
        const line = yield* deploymentLine(targets, network, deployment);
        yield* Console.log(line);
      }
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List each selector and the version it runs"),
  Command.withDescription(
    "List what runs where in the targets' networks: each selector and the version it points at. " +
      "A server runs the bundles of every deployment whose selector picks it; of bundles with the same name, the newer wins.",
  ),
);

export const deploymentsCommand = Command.make("deployments").pipe(
  Command.withShortDescription("Show what runs where in the targets' networks"),
  Command.withDescription("The deployments of the targets' networks: which version each selector runs."),
  Command.withSubcommands([listDeployments]),
);

export const rollbackCommand = Command.make("rollback", {
  version: Argument.String("version").pipe(Argument.optional, Argument.withDescription("The version to go back to, by its id or the first 12 or more characters of it; the one the target ran before by default.")),
  target: targetFlag,
  selector: selectorFlag,
  root: rootFlag,
  api: apiFlag,
  strict: strictFlag,
}, ({ version, target: name, selector: chosen, root, api, strict }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* Effect.flatMap(Effect.flatMap(findTarget(project.targets, name), supported), (found) => aimed(found, chosen));
    const client = yield* managerClient(at);
    // The version the rollback goes to, compared as a deploy would be: the one named, else the one the target ran
    // before. Without either, the API says why there is nothing to roll back to.
    const selector = yield* assignedSelector(target.selector);
    const { assignments } = yield* refused(client.admin.revisions({ query: { network: target.network } }));
    const before = Option.flatMap(Array.findFirst(assignments, (assignment) => assignment.selector === selector), ({ previous }) => Option.fromUndefinedOr(previous));
    const ref = Option.orElse(version, () => before);
    if (Option.isSome(ref)) {
      const goingTo = yield* revisionOf(at, target.network, ref.value);
      yield* checkVersions(at, target, goingTo.bundles, strict, "Not rolled back");
    }
    const deployed = yield* refused(client.admin.rollback({
      payload: { network: target.network, selector: apiSelector(target.selector), ...(Option.isSome(version) ? { revision: version.value } : {}) },
    }));
    yield* Console.log(`Rolled ${where(target)} back to version ${versionOf(deployed)}`);
  })
).pipe(
  Command.withShortDescription("Point a target back at an earlier version"),
  Command.withDescription(
    "Point a target back at an earlier version: the one it ran before, or the one named. Every server its selector picks swaps it in, players connected.\n\n" +
      "Rolling back twice goes forward again. After mk undeploy, which ends the target's history, name the version.",
  ),
  Command.withExamples([
    { command: "mk rollback", description: "Back to the version the only target ran before" },
    { command: "mk rollback 3f2a9c1e7b4d --target prod", description: "Back to a version mk versions list shows" },
  ]),
);

export const undeployCommand = Command.make("undeploy", { target: targetArgument, selector: selectorFlag, root: rootFlag, api: apiFlag }, ({ target: name, selector, root, api }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* Effect.flatMap(findTarget(project.targets, name), (found) => aimed(found, selector));
    const client = yield* managerClient(at);
    const ended = yield* refused(client.admin.unpublish({ query: { network: target.network, selector: apiSelector(target.selector) } }));
    yield* Console.log(
      `Ended the deployment of version ${short(ended.revision)} to ${where(target)}; each server keeps what other deployments give it. The version stays: mk versions deploy ${short(ended.revision)} ${flagsOf(target)}`,
    );
  })
).pipe(
  Command.withShortDescription("End a target's deployment"),
  Command.withDescription(
    "End a target's deployment: the servers its selector picks stop its bundles, players connected, and keep what other deployments give them.\n\n" +
      "The version stays, to deploy again, but the deployment's history goes with it: mk rollback then needs the version named.",
  ),
);
