/**
 * Versions and deployments (docs/projects.md, "Versionen und Deployments"), named as in Wrangler: a version is the
 * bundles of one build, its id the hash of their contents; a deployment points a target's selector at a version, and
 * every server of the target's network the selector picks runs it. The commands read the targets from the project's
 * `vite.config.ts` and upload exactly what its build left in `dist/`, each bundle checked against `minekube.json`.
 */
import * as LabelSelector from "@minekube/network/LabelSelector";
import { type Assignment, type Bundle, type BundleSource, type Revision, type Revisions, Revisions as RevisionsSchema, platformLabel, runningVersion, runsVersion, versionLabel } from "@minekube/network/Registry";
import {
  type Config,
  deployable,
  apiSelector,
  supportedForDeploy,
  supportedTarget as supported,
  target as findTarget,
  UnknownTarget,
} from "@minekube/vite/Config";
import { read, summary } from "@minekube/vite/Manifest";
import { Array, Console, Effect, Option, Path, Record, Schema, String } from "effect";
import { commandApi, describedApi } from "./apis.ts";
import { addressOf, afterDeploy, networkDomain, printNext } from "./next.ts";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Project from "./project.ts";
import { ensureFixed, replaceInstancesFlag } from "./instances.ts";
import { asOwner, localTime, managerClient, membersOf, refused } from "./minekube-api.ts";
import { jsonFlag, printJson } from "./output.ts";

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

/** Where a target's deployment goes, as `mk` prints it: `prod (every server of play)`. */
const where = (target: { readonly name: string; readonly network: string; readonly selector: string }) =>
  `${target.name} (${target.selector === "*" ? "every server" : `the servers ${target.selector} picks`} in ${target.network})`;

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
 * bundles a network runs, each checked against its SHA-256 in `minekube.json`. Client bundles stay on this machine.
 */
const built = Effect.fn("built")(function* (root: string, api: string) {
  const { outDir } = yield* Project.build(root, Option.some(api));
  const path = yield* Path.Path;
  const { manifest, sources } = yield* read(outDir);
  const server = Array.filter(sources, (bundle) => deployable(bundle.platform));
  const client = Array.filter(sources, (bundle) => !deployable(bundle.platform));
  yield* Console.log(`Built ${summary(sources)} into ${path.relative(process.cwd(), outDir) || "."}`);
  if (client.length > 0) yield* Console.log(`Not uploaded: ${summary(client)}, which runs in clients, not on a network's servers`);
  if (server.length === 0) return yield* NoVersion.make({ reason: "No bundle to upload: vite.config.ts names only client bundles" });
  const bundles = Array.flatMap(server, ({ name, platform, source, version }) =>
    deployable(platform) ? [{ name, platform, source, ...(version === undefined ? {} : { version }) } satisfies BundleSource] : []);
  return { manifest, bundles, uploaded: summary(server) };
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

/** Points `target`'s selector at the version `id`, whole or as `mk` prints it. */
const assign = Effect.fn("assign")(function* (api: string, target: { readonly network: string; readonly selector: string }, id: string) {
  const client = yield* managerClient(api);
  return yield* refused(client.admin.publish({ payload: { network: target.network, selector: apiSelector(target.selector), revision: id } }));
});

export const deployCommand = Command.make("deploy", {
  target: targetArgument,
  root: rootFlag,
  message: messageFlag,
  tag: tagFlag,
  api: apiFlag,
  strict: strictFlag,
  replaceInstances: replaceInstancesFlag,
}, ({ target: name, root, message, tag, api, strict, replaceInstances }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* Effect.flatMap(findTarget(project.targets, name), supported);
    const path = yield* Path.Path;
    const { bundles, uploaded } = yield* built(root, at);
    yield* checkVersions(at, target, bundles, strict);
    // The fixed instances first: a refusal leaves the deployment as it was.
    yield* ensureFixed(at, target.network, project, replaceInstances);
    const described = yield* description(path.resolve(root), message, tag);
    const client = yield* managerClient(at);
    const version = yield* refused(client.admin.publish({
      payload: { network: target.network, selector: apiSelector(target.selector), bundles, ...described },
    }));
    yield* Console.log(`Deployed version ${short(version.id)} to ${where(target)}: ${uploaded}`);
    const domain = yield* networkDomain(at);
    yield* Console.log(`Players join ${addressOf({ network: target.network, domain })}`);
    yield* printNext(afterDeploy);
  })
).pipe(
  Command.withShortDescription("Build, upload and deploy the project to a target"),
  Command.withDescription(
    "Build the project as mk build does, upload what dist/ holds as a version of the target's network, and deploy it to the target: " +
      "every server its selector picks gets the bundles of its platform from the API and swaps them in, players connected.\n\n" +
      "First it ensures the fixed instances of vite.config.ts in the target's network: a new one is created stopped, a changed one replaced, unless players are on it.\n\n" +
      asOwner,
  ),
  Command.withExamples([
    { command: "mk deploy", description: "Deploy to the only target in vite.config.ts" },
    { command: "mk deploy prod --message \"New map\"", description: "Deploy to the target prod, with a message for the version" },
  ]),
);

const upload = Command.make("upload", { target: targetFlag, root: rootFlag, message: messageFlag, tag: tagFlag, api: apiFlag }, ({ target: name, root, message, tag, api }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const into = yield* network(project.targets, name);
    const path = yield* Path.Path;
    const { bundles, uploaded } = yield* built(root, at);
    const described = yield* description(path.resolve(root), message, tag);
    const client = yield* managerClient(at);
    const version = yield* refused(client.admin.publish({ payload: { network: into, bundles, ...described } }));
    yield* Console.log(`Uploaded version ${short(version.id)} to ${into}: ${uploaded}. No server runs it until mk versions deploy ${short(version.id)}.`);
  })
).pipe(
  Command.withShortDescription("Upload a version without deploying it"),
  Command.withDescription("Build the project and upload what dist/ holds as a version of the target's network, without deploying it: mk versions deploy deploys it later."),
);

/** `(target prod)` for a deployment one of `targets` makes, as `mk` lists it. */
const targetsAt = Effect.fn("targetsAt")(function* (targets: Config["targets"], network: string, selector: string) {
  const names: string[] = [];
  for (const [name, target] of Record.toEntries(targets ?? {})) {
    if (target.network !== network) continue;
    const normalized = yield* Effect.option(assignedSelector(target.selector));
    if (Option.contains(normalized, selector)) names.push(name);
  }
  return names.length === 0 ? "" : `  (target ${Array.join(names, ", ")})`;
});

const shownSelector = (selector: string) => (selector === "" ? "*" : selector);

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
  root: rootFlag,
  api: apiFlag,
  strict: strictFlag,
}, ({ version, target: name, root, api, strict }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* Effect.flatMap(findTarget(project.targets, name), supported);
    // The version's bundles, however old, to compare before the API assigns it.
    const named = yield* revisionOf(at, target.network, version);
    yield* checkVersions(at, target, named.bundles, strict);
    const deployed = yield* assign(at, target, named.id);
    yield* Console.log(`Deployed version ${versionOf(deployed)} to ${where(target)}`);
  })
).pipe(
  Command.withShortDescription("Deploy an uploaded version to a target"),
  Command.withDescription("Deploy a version uploaded before to a target: every server its selector picks swaps it in, players connected."),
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
  root: rootFlag,
  api: apiFlag,
  strict: strictFlag,
}, ({ version, target: name, root, api, strict }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* Effect.flatMap(findTarget(project.targets, name), supported);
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

export const undeployCommand = Command.make("undeploy", { target: targetArgument, root: rootFlag, api: apiFlag }, ({ target: name, root, api }) =>
  Effect.gen(function* () {
    const { config: project, api: at } = yield* projectAt(root, api);
    const target = yield* findTarget(project.targets, name);
    const client = yield* managerClient(at);
    const ended = yield* refused(client.admin.unpublish({ query: { network: target.network, selector: apiSelector(target.selector) } }));
    yield* Console.log(
      `${where(target)} no longer runs version ${short(ended.revision)}; each server keeps what other deployments give it. The version stays: mk versions deploy ${short(ended.revision)} --target ${target.name}`,
    );
  })
).pipe(
  Command.withShortDescription("End a target's deployment"),
  Command.withDescription(
    "End a target's deployment: the servers its selector picks stop its bundles, players connected, and keep what other deployments give them.\n\n" +
      "The version stays, to deploy again, but the deployment's history goes with it: mk rollback then needs the version named.",
  ),
);
