import type { BundleSource, Revision } from "@minekube/network/Registry";
import { Array, Console, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { buildGame, buildNetwork } from "./dev.ts";
import { api, localTime, networkFlag, refused, registryFlag } from "./registry.ts";

class NothingToPublish extends Schema.TaggedError<NothingToPublish, { readonly brand: unique symbol }>()("NothingToPublish", { message: Schema.String }) {}

const selectorFlag = Flag.String("selector").pipe(
  Flag.withAlias("l"),
  Flag.withDefault(""),
  Flag.withDescription("The instances that run it, as a label selector like kubectl's -l: channel=canary. Every instance of the network without one."),
);

/** A revision id, shortened as `mk` prints it. */
const short = (id: string) => String.slice(id, 0, 12);

const kilobytes = (source: string) => `${(new TextEncoder().encode(source).length / 1024).toFixed(0)} KB`;

/** The bundles of the project in `directory`, built as `mk dev` builds them and named as it names them. */
const bundlesOf = Effect.fn("bundlesOf")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = path.resolve(directory);
  const name = path.basename(project);
  if (!/^[a-z0-9]([-_a-z0-9]{0,62}[a-z0-9])?$/u.test(name)) {
    return yield* NothingToPublish.make({ message: `${name} is no bundle name: lowercase letters, digits, - and _, as the project's folder is named.` });
  }
  const bundles: BundleSource[] = [];
  if (yield* fs.exists(path.join(project, "src/game.ts"))) {
    const source = yield* buildGame(project);
    bundles.push({ name, platform: "paper", source });
  }
  if (yield* fs.exists(path.join(project, "network/velocity.ts"))) {
    const source = yield* buildNetwork(project);
    bundles.push({ name, platform: "velocity", source });
  }
  if (bundles.length === 0) return yield* NothingToPublish.make({ message: `${project} has neither src/game.ts (a game) nor network/velocity.ts (a network bundle).` });
  return bundles;
});

const describe = (revision: Revision) => Array.join(Array.map(revision.bundles, ({ name, platform }) => `${name} (${platform})`), ", ");

export const publishCommand = Command.make("publish", {
  directory: Argument.String("directory").pipe(Argument.withDefault("."), Argument.withDescription("The project, as for mk dev.")),
  network: networkFlag,
  selector: selectorFlag,
  revision: Flag.String("revision").pipe(Flag.optional, Flag.withDescription("Assign an earlier revision instead of building the project: rolls back (mk revisions lists them).")),
  registry: registryFlag,
}, ({ directory, network, selector, revision, registry }) =>
  Effect.gen(function* () {
    const client = yield* api(registry);
    const where = selector === "" ? "every instance" : selector;
    if (Option.isSome(revision)) {
      // The id as `mk revisions` prints it, or whole.
      const { revisions } = yield* refused(client.admin.revisions({ query: { network } }));
      // The list holds the newest revisions; a full id reaches an older one too.
      const matching = /^[0-9a-f]{64}$/u.test(revision.value) ? [{ id: revision.value }] : Array.filter(revisions, ({ id }) => String.startsWith(id, revision.value));
      if (matching.length !== 1) {
        return yield* NothingToPublish.make({ message: `${network} has ${matching.length === 0 ? "no" : "more than one"} revision ${revision.value}; mk revisions --network ${network} lists them.` });
      }
      const assigned = yield* refused(client.admin.publish({ payload: { network, selector, revision: matching[0]!.id } }));
      return yield* Console.log(`${network}: ${where} runs revision ${short(assigned.id)} again: ${describe(assigned)}`);
    }
    const bundles = yield* bundlesOf(directory);
    const published = yield* refused(client.admin.publish({ payload: { network, selector, bundles } }));
    yield* Console.log(`${network}: ${where} runs revision ${short(published.id)}: ${Array.join(Array.map(bundles, ({ name, platform, source }) => `${name} (${platform}, ${kilobytes(source)})`), ", ")}`);
  })
).pipe(Command.withDescription(
  "Build the project as mk dev does and roll it out to a network's instances: each instance the selector picks gets the bundles for its platform from the registry and swaps them in, players connected. " +
    "As the owner of the network (mk login), or an admin.",
));

export const revisionsCommand = Command.make("revisions", { network: networkFlag, registry: registryFlag }, ({ network, registry }) =>
  Effect.gen(function* () {
    const client = yield* api(registry);
    const { assignments, revisions } = yield* refused(client.admin.revisions({ query: { network } }));
    if (revisions.length === 0) return yield* Console.log(`Nothing published in ${network} yet: mk publish --network ${network}`);
    yield* Console.log(assignments.length === 0 ? "Running: nothing (mk publish assigns a revision)" : "Running:");
    for (const assignment of assignments) {
      yield* Console.log(`  ${String.padEnd(assignment.selector === "" ? "every instance" : assignment.selector, 24)}  ${short(assignment.revision)}  since ${localTime(assignment.at)} by ${assignment.by}`);
    }
    yield* Console.log("Revisions, newest first:");
    for (const revision of revisions) yield* Console.log(`  ${short(revision.id)}  ${localTime(revision.createdAt)} by ${revision.by}  ${describe(revision)}`);
  })
).pipe(Command.withDescription("What runs where in a network, and its revisions, to roll back to with mk publish --revision. As the owner of the network (mk login), or an admin."));

export const unpublishCommand = Command.make("unpublish", { network: networkFlag, selector: selectorFlag, registry: registryFlag }, ({ network, selector, registry }) =>
  Effect.gen(function* () {
    const client = yield* api(registry);
    const ended = yield* refused(client.admin.unpublish({ query: { network, selector } }));
    const where = ended.selector === "" ? "every instance" : ended.selector;
    yield* Console.log(`${network}: ${where} no longer runs revision ${short(ended.revision)}; each keeps what other assignments give it (mk revisions).`);
  })
).pipe(Command.withDescription(
  "End what mk publish assigned to a selector: the instances it picked stop those bundles, players connected, and keep what other selectors give them. " +
    "The revision stays, to assign again with mk publish --revision. As the owner of the network (mk login), or an admin.",
));
