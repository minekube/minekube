/**
 * Versions and deployments of a network, as the Minekube API keeps them, named as in Wrangler: a version is the bundles
 * of one build, its id the hash of their contents; a deployment points a selector at a version, and every server of
 * the network the selector picks runs it. The stack makes them (`mk deploy`: a `Deployment` resource builds, uploads
 * and deploys); these commands are views of what the API holds, and the one-off operations that are not desired state:
 * deploying a version that exists to a selector, rolling a selector back, ending its deployment.
 */
import * as LabelSelector from "@minekube/network/LabelSelector";
import { type Assignment, type Bundle, type Revision, Revisions as RevisionsSchema, platformLabel, runningVersion, runsVersion, versionLabel } from "@minekube/network/Registry";
import { Array, Console, Effect, Option, Record, Schema, String } from "effect";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import { apiFlag, asOwner, localTime, managerClient, membersOf, networkFlag } from "./minekube-api.ts";
import { refused } from "@minekube/alchemy/Manager";
import { jsonFlag, Output, printJson } from "./output.ts";

class BundlesLeave extends Schema.TaggedError<BundlesLeave, { readonly brand: unique symbol }>()("BundlesLeave", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

class SelectorUnclear extends Schema.TaggedError<SelectorUnclear, { readonly brand: unique symbol }>()("SelectorUnclear", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

class OtherVersions extends Schema.TaggedError<OtherVersions, { readonly brand: unique symbol }>()("OtherVersions", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A version id, shortened as `mk` prints it. */
const short = (id: string) => String.slice(id, 0, 12);

/** Every server of a network, written out so that a forgotten selector never rolls out to all of them. */
const everyServer = "*";

const selectorFlag = Flag.String("selector").pipe(
  Flag.withMetavar("selector"),
  Flag.optional,
  Flag.withDescription(
    "The servers of the network, as the deployment names them: \"*\" for every server, or a label selector such as channel=canary. " +
      "Without it, the network's only deployment; a network with several needs one named.",
  ),
);

const yesFlag = Flag.Boolean("yes").pipe(
  Flag.withAlias("y"),
  Flag.withDefault(false),
  Flag.withDescription("Deploy even when bundles the selector's servers run now leave them, without asking. Without it mk asks at a terminal and refuses elsewhere."),
);

const strictFlag = Flag.Boolean("strict-versions").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Refuse while a server the selector picks runs another version of a bundle's platform than the bundle was built for; without it mk only warns.",
  ),
);

const fullFlag = Flag.Boolean("full").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Shows each version's whole id rather than its first 12 characters, for a version that shares them with another."),
);

/** The selector as the API keeps it: normalized, and empty for every server. */
const apiSelector = (selector: string) =>
  selector === everyServer ? Effect.succeed("") : Effect.map(LabelSelector.parse(selector), LabelSelector.format);

/** A selector as `mk` prints it. */
const shownSelector = (selector: string) => (selector === "" ? everyServer : selector);

/** Where a deployment goes, as `mk` prints it: `every server in play`, or `the servers channel=canary picks in play`. */
const where = (target: { readonly network: string; readonly selector: string }) =>
  `${target.selector === "" || target.selector === everyServer ? "every server" : `the servers ${target.selector} picks`} in ${target.network}`;

/** The flags that name `target` again: `--network play`, and `--selector` where it names servers. */
const flagsOf = (target: { readonly network: string; readonly selector: string }) =>
  `--network ${target.network}${target.selector === "" ? "" : ` --selector ${/^[A-Za-z0-9=,._/-]+$/.test(target.selector) ? target.selector : `'${target.selector}'`}`}`;

/** A bundle as the version check sees it: its platform and the version it was built for, if it names one. */
type Versioned = Pick<Bundle, "name" | "platform" | "version">;

/** A bundle of a version as `mk` lists it: `arena (paper 26.3)`. */
const bundleOf = ({ name, platform, version }: Versioned) => `${name} (${platform}${version === undefined ? "" : ` ${version}`})`;

const describeVersion = (revision: Revision) =>
  Array.join([
    Array.join(Array.map(revision.bundles, bundleOf), ", "),
    ...(revision.message === undefined ? [] : [`"${revision.message}"`]),
    ...(revision.tag === undefined ? [] : [revision.tag]),
  ], "  ");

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
 * The selector a command acts on, as the API keeps it: the one `--selector` names, else the network's only
 * deployment's. `whenNone` is what a network with no deployment gets: every server for a deploy, nothing to roll back
 * for the rest.
 */
const selectorOf = Effect.fn("selectorOf")(function* (given: {
  readonly api: string;
  readonly network: string;
  readonly flag: Option.Option<string>;
  readonly whenNone: "every" | "unclear";
}) {
  if (Option.isSome(given.flag)) {
    const named = given.flag.value;
    return yield* Effect.mapError(apiSelector(named), () => SelectorUnclear.make({ reason: `--selector: "${named}" is no label selector; write it as kubectl -l takes it, such as "channel=canary"` }));
  }
  const client = yield* managerClient(given.api);
  const { assignments } = yield* refused(client.admin.revisions({ query: { network: given.network } }));
  const [only, ...others] = assignments;
  if (only !== undefined && others.length === 0) return only.selector;
  if (only === undefined && given.whenNone === "every") return "";
  const known = Array.join(Array.map(assignments, ({ selector }) => shownSelector(selector)), ", ");
  return yield* SelectorUnclear.make({
    reason: only === undefined
      ? `${given.network} has no deployment: name the servers with --selector`
      : `${given.network} has the deployments ${known}: name one with --selector`,
  });
});

/**
 * The servers of `target` that run another version of a bundle's platform than the bundle was built for, by the
 * system labels the API gives them (`minekube.com/platform`, `/version`), each with the bundles it concerns.
 * Servers that say no version, and bundles uploaded without one, are not compared.
 */
const otherVersions = Effect.fn("otherVersions")(function* (api: string, target: { readonly network: string; readonly selector: string }, bundles: ReadonlyArray<Versioned>) {
  const client = yield* managerClient(api);
  const query = target.selector === "" ? {} : { selector: yield* LabelSelector.parse(target.selector) };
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
  target: { readonly network: string; readonly selector: string },
  bundles: ReadonlyArray<Versioned>,
  strict: boolean,
  refusal: "Not deployed" | "Not rolled back" = "Not deployed",
) {
  const found = yield* otherVersions(api, target, bundles);
  if (found.length === 0) return;
  const lines = Array.map(found, ({ instance, platform, running, concerned }) =>
    `  ${String.slice(instance.id, 0, 12)}  ${instance.online ? "online " : "offline"}  ${platform} ${running}: ${Array.join(Array.map(concerned, ({ name, version }) => `${name} is built for ${version}`), ", ")}`);
  const head = `${found.length === 1 ? "A server" : `${found.length} servers`} of ${where(target)} ${found.length === 1 ? "runs" : "run"} another platform version than the bundles were built for:`;
  if (strict) {
    return yield* OtherVersions.make({ reason: Array.join([head, ...lines, `${refusal} (strict versions). Build for their version, or update them first.`], "\n") });
  }
  yield* Console.error(Array.join([`Warning: ${head}`, ...lines, "They get the bundles anyway and their connectors warn; --strict-versions refuses instead."], "\n"));
});

/**
 * The bundles of the version `selector` runs now (`current`) that `bundles` leave out, as a head line and one line
 * each, with whether another deployment keeps it on those servers; none when every one stays.
 */
const leavingOf = (given: {
  readonly selector: string;
  readonly network: string;
  readonly deployments: ReadonlyArray<{ readonly assignment: Assignment; readonly revision: Revision }>;
  readonly current: { readonly revision: Revision };
  readonly bundles: ReadonlyArray<{ readonly name: string; readonly platform: string }>;
}) => {
  const { selector, network, deployments } = given;
  const revision = given.current.revision;
  const leaving = Array.filter(revision.bundles, (bundle) => !Array.some(given.bundles, sameBundle(bundle)));
  if (leaving.length === 0) return Option.none();
  const servers = `every server ${shownSelector(selector)} picks in ${network}`;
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

/**
 * What a selector getting a version changes, said before it does: each bundle the selector's servers run now that the
 * new version leaves out, which a terminal confirms and `--yes` allows, and which is refused anywhere else.
 */
const beforeAssigning = Effect.fn("beforeAssigning")(function* (given: {
  readonly api: string;
  readonly target: { readonly network: string; readonly selector: string };
  readonly bundles: ReadonlyArray<Pick<Bundle, "name" | "platform" | "version">>;
  readonly yes: boolean;
}) {
  const { api, target } = given;
  const deployments = yield* deploymentsIn(api, target.network);
  const current = Array.findFirst(deployments, ({ assignment }) => assignment.selector === target.selector);
  if (Option.isNone(current)) return;
  const said = leavingOf({ selector: target.selector, network: target.network, deployments, current: current.value, bundles: given.bundles });
  if (Option.isNone(said)) return;
  const { head, lines, count } = said.value;
  if (given.yes) return yield* Console.error(Array.join([`Warning: ${head}`, ...lines], "\n"));
  const output = yield* Output;
  if (!output.interactive) {
    return yield* BundlesLeave.make({ reason: Array.join([head, ...lines, "Deploy them too, or --yes to take them off those servers."], "\n") });
  }
  yield* Console.error(Array.join([head, ...lines], "\n"));
  const go = yield* Prompt.Confirm({ message: `Take ${count === 1 ? "it" : "them"} off those servers?`, initial: false });
  if (!go) return yield* BundlesLeave.make({ reason: "Not deployed: nothing changed." });
});

/** Each network's versions and deployments, as the API answers them, for the listings. */
const ListedJson = Schema.Record(Schema.String, RevisionsSchema);

const listing = Effect.fn("listing")(function* (api: string, network: string) {
  const client = yield* managerClient(api);
  return yield* refused(client.admin.revisions({ query: { network } }));
});

const deploymentLine = (deployment: Assignment) => {
  const previous = deployment.previous === undefined ? "" : `, before ${short(deployment.previous)}`;
  return `  ${String.padEnd(shownSelector(deployment.selector), 24)}  ${short(deployment.revision)}  since ${localTime(deployment.at)} by ${deployment.by}${previous}`;
};

const listVersions = Command.make("list", { network: networkFlag, api: apiFlag, full: fullFlag, json: jsonFlag }, ({ network, api, full, json }) =>
  Effect.gen(function* () {
    const id = full ? (revision: Revision) => revision.id : (revision: Revision) => short(revision.id);
    const listed = yield* listing(api, network);
    const { assignments, revisions } = listed;
    if (json) return yield* printJson(ListedJson)(Record.fromEntries([[network, listed]]));
    if (revisions.length === 0) return yield* Console.log(`${network} has no versions yet: mk deploy uploads one`);
    yield* Console.log(`Versions in ${network}, newest first:`);
    for (const revision of revisions) {
      const running = Array.filter(assignments, (assignment) => assignment.revision === revision.id);
      const at = running.length === 0 ? "" : `  <- ${Array.join(Array.map(running, ({ selector }) => shownSelector(selector)), ", ")}`;
      yield* Console.log(`  ${id(revision)}  ${localTime(revision.createdAt)} by ${revision.by}  ${describeVersion(revision)}${at}`);
    }
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List the newest versions of a network and where they run"),
  Command.withDescription(`List the 50 newest versions of a network, with the selectors that run them.\n\n${asOwner}`),
);

const deployVersion = Command.make("deploy", {
  version: Argument.String("version").pipe(Argument.withDescription("The version: its id, or the first 12 or more characters of it, as mk versions list shows them.")),
  network: networkFlag,
  selector: selectorFlag,
  api: apiFlag,
  strict: strictFlag,
  yes: yesFlag,
}, ({ version, network, selector: flag, api, strict, yes }) =>
  Effect.gen(function* () {
    const selector = yield* selectorOf({ api, network, flag, whenNone: "every" });
    const target = { network, selector };
    // The version's bundles, however old, to compare before the API assigns it.
    const named = yield* revisionOf(api, network, version);
    yield* checkVersions(api, target, named.bundles, strict);
    yield* beforeAssigning({ api, target, bundles: named.bundles, yes });
    const client = yield* managerClient(api);
    const deployed = yield* refused(client.admin.publish({ payload: { network, selector, revision: named.id } }));
    yield* Console.log(`Deployed version ${short(deployed.id)} to ${where(target)}: ${Array.join(Array.map(deployed.bundles, bundleOf), ", ")}`);
  })
).pipe(
  Command.withShortDescription("Deploy a version that exists to some servers of a network"),
  Command.withDescription(
    "Deploy a version the network has (mk versions list) to the servers of a deployment: every server its selector picks swaps it in, players connected. " +
      "A one-off change: the stack's own deployment makes the next version again on the next mk deploy. " +
      "When a bundle those servers run now is not in it, mk names it and asks first, and refuses without --yes where it cannot ask.\n\n" +
      asOwner,
  ),
);

export const versionsCommand = Command.make("versions").pipe(
  Command.withShortDescription("List and deploy a network's versions"),
  Command.withDescription("The versions of a network: the bundles of one build each, named by the hash of their contents. mk deploy makes them from the stack."),
  Command.withSubcommands([listVersions, deployVersion]),
);

const listDeployments = Command.make("list", { network: networkFlag, api: apiFlag, json: jsonFlag }, ({ network, api, json }) =>
  Effect.gen(function* () {
    const revisions = yield* listing(api, network);
    if (json) return yield* printJson(ListedJson)(Record.fromEntries([[network, revisions]]));
    if (revisions.assignments.length === 0) return yield* Console.log(`${network} runs nothing: mk deploy deploys a version`);
    yield* Console.log(`Deployments in ${network}, newest first: selector, version, since, by`);
    for (const deployment of revisions.assignments) yield* Console.log(deploymentLine(deployment));
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List each selector and the version it runs"),
  Command.withDescription(
    "List what runs where in a network: each selector and the version it points at. " +
      "A server runs the bundles of every deployment whose selector picks it; of bundles with the same name, the newer wins.",
  ),
);

export const deploymentsCommand = Command.make("deployments").pipe(
  Command.withShortDescription("Show what runs where in a network"),
  Command.withDescription("The deployments of a network: which version each selector runs."),
  Command.withSubcommands([listDeployments]),
);

export const rollbackCommand = Command.make("rollback", {
  version: Argument.String("version").pipe(Argument.optional, Argument.withDescription("The version to go back to, by its id or the first 12 or more characters of it; the one the selector ran before by default.")),
  network: networkFlag,
  selector: selectorFlag,
  api: apiFlag,
  strict: strictFlag,
}, ({ version, network, selector: flag, api, strict }) =>
  Effect.gen(function* () {
    const selector = yield* selectorOf({ api, network, flag, whenNone: "unclear" });
    const target = { network, selector };
    const client = yield* managerClient(api);
    // The version the rollback goes to, compared as a deploy would be: the one named, else the one the selector ran
    // before. Without either, the API says why there is nothing to roll back to.
    const { assignments } = yield* refused(client.admin.revisions({ query: { network } }));
    const before = Option.flatMap(Array.findFirst(assignments, (assignment) => assignment.selector === selector), ({ previous }) => Option.fromUndefinedOr(previous));
    const ref = Option.orElse(version, () => before);
    if (Option.isSome(ref)) {
      const goingTo = yield* revisionOf(api, network, ref.value);
      yield* checkVersions(api, target, goingTo.bundles, strict, "Not rolled back");
    }
    const deployed = yield* refused(client.admin.rollback({
      payload: { network, selector, ...(Option.isSome(version) ? { revision: version.value } : {}) },
    }));
    yield* Console.log(`Rolled ${where(target)} back to version ${versionOf(deployed)}`);
  })
).pipe(
  Command.withShortDescription("Point a deployment back at an earlier version"),
  Command.withDescription(
    "Point a deployment of a network back at an earlier version: the one it ran before, or the one named. Every server its selector picks swaps it in, players connected. " +
      "A one-off change, as mk versions deploy is.\n\n" +
      "Rolling back twice goes forward again. After mk undeploy, which ends the deployment's history, name the version.",
  ),
  Command.withExamples([
    { command: "mk rollback --network play", description: "Back to the version the network's only deployment ran before" },
    { command: "mk rollback 3f2a9c1e7b4d --network play --selector channel=canary", description: "Back to a version mk versions list shows" },
  ]),
);

export const undeployCommand = Command.make("undeploy", { network: networkFlag, selector: selectorFlag, api: apiFlag }, ({ network, selector: flag, api }) =>
  Effect.gen(function* () {
    const selector = yield* selectorOf({ api, network, flag, whenNone: "unclear" });
    const target = { network, selector };
    const client = yield* managerClient(api);
    const ended = yield* refused(client.admin.unpublish({ query: { network, selector } }));
    yield* Console.log(
      `Ended the deployment of version ${short(ended.revision)} to ${where(target)}; each server keeps what other deployments give it. The version stays: mk versions deploy ${short(ended.revision)} ${flagsOf(target)}`,
    );
  })
).pipe(
  Command.withShortDescription("End a deployment of a network"),
  Command.withDescription(
    "End a deployment: the servers its selector picks stop its bundles, players connected, and keep what other deployments give them. A one-off change: the stack's deployment makes it again on the next mk deploy.\n\n" +
      "The version stays, to deploy again, but the deployment's history goes with it: mk rollback then needs the version named.",
  ),
);
