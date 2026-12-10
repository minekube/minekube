/**
 * The vocabulary of an architecture graph as Effect Schemas: every node and edge is a tagged struct, so the types
 * come from the Schemas, a graph decodes and encodes as data, and code switches on `_tag`.
 */
import { Schema } from "effect";

/** How far down a block sits: 0 the primitives every deployment speaks, 4 one deployment's own code. */
export const Layer = Schema.Literals([0, 1, 2, 3, 4]);
export type Layer = typeof Layer.Type;

export const BlockLayer = Schema.Literals([1, 2, 3, 4]);

/** Where a block's code runs. `jvm` is Kotlin or Java, `graaljs` JavaScript inside a server's JVM. */
export const Place = Schema.Literals(["jvm", "graaljs", "rust", "bun", "workers", "browser"]);
export type Place = typeof Place.Type;

const Text = Schema.NonEmptyString;

/**
 * Where a block comes from: written new, taken from the old tree (as it is or reworked), or a package someone else
 * publishes, which has no place in the tree.
 */
export const Origin = Schema.Union([
  Schema.TaggedStruct("New", {}),
  Schema.TaggedStruct("Old", { change: Schema.Literals(["keep", "rework"]), paths: Schema.NonEmptyArray(Text) }),
  Schema.TaggedStruct("External", { package: Text }),
]);
export type Origin = typeof Origin.Type;

/** A rule every decision is checked against. Settled by definition. */
export const Principle = Schema.TaggedStruct("Principle", { title: Text, statement: Text, source: Text });
export type Principle = typeof Principle.Type;

/** A layer-0 building block: what two deployments need to talk, and nothing more. It uses nothing. */
export const Primitive = Schema.TaggedStruct("Primitive", { title: Text, what: Text });
export type Primitive = typeof Primitive.Type;

/** A building block of layers 1 to 4: code with a place to run and an origin. */
export const Block = Schema.TaggedStruct("Block", {
  layer: BlockLayer,
  title: Text,
  what: Text,
  runs: Schema.NonEmptyArray(Place),
  origin: Origin,
  /** Where it lives in the tree, once built: a folder of its layer's (`Laws.placed`). None for an external package. */
  at: Schema.optionalKey(Schema.NonEmptyArray(Text)),
  /** It serves a contract (an RpcGroup at a URL) that operators, the CLI and stacks call: a service, or a host. */
  contract: Schema.optionalKey(Schema.Literal(true)),
  /** A rule someone chose (who may use what), as opposed to a mechanism. */
  policy: Schema.optionalKey(Schema.Literal(true)),
});
export type Block = typeof Block.Type;

/** What someone can do: a player, a developer or an operator. */
export const Feature = Schema.TaggedStruct("Feature", {
  title: Text,
  story: Text,
  /** Works on primitives and runtimes alone, with no service of layer 3. */
  core: Schema.optionalKey(Schema.Literal(true)),
  /** An operator's capability: a service, the CLI and the config surface all offer it. */
  operator: Schema.optionalKey(Schema.Literal(true)),
  /** Tests of the old tree its acceptance starts from, as a block's origin names old code. */
  formerly: Schema.optionalKey(Schema.NonEmptyArray(Text)),
});
export type Feature = typeof Feature.Type;

/** One answer a decision could take, and what it costs. */
export const Choice = Schema.Struct({ title: Text, tradeoff: Schema.optionalKey(Text) });
export type Choice = typeof Choice.Type;

/** The answer a decision took: which option, why, and whether the user settled it or it is a proposal. */
export const Selection = Schema.Struct({ option: Text, why: Text, settled: Schema.Boolean });
export type Selection = typeof Selection.Type;

/**
 * A question with its options. No selection: open. A selection not settled: proposed, awaiting the user. A settled
 * one: decided. `revisitWhen` names what would reopen it.
 */
export const Decision = Schema.TaggedStruct("Decision", {
  question: Text,
  options: Schema.Record(Schema.String, Choice),
  selected: Schema.optionalKey(Selection),
  revisitWhen: Schema.optionalKey(Text),
  source: Text,
});
export type Decision = typeof Decision.Type;

/** A concept of the old tree that does not come back as such. */
export const Retired = Schema.TaggedStruct("Retired", { title: Text, where: Schema.NonEmptyArray(Text) });
export type Retired = typeof Retired.Type;

/** A calendar day, as a finding is dated. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

/**
 * How a finding is known: measured (its report in `architecture/evidence`), documented (a specification or the
 * docs at a URL), or read in someone's source code.
 */
export const Evidence = Schema.Union([
  /** A test in the tree that shows it on every run: if the world changes, the commit goes red. Preferred wherever it is cheap to repeat. */
  Schema.TaggedStruct("Tested", { file: Text, name: Text }),
  Schema.TaggedStruct("Measured", { report: Text }),
  Schema.TaggedStruct("Documented", { url: Text }),
  Schema.TaggedStruct("Read", { where: Text }),
]);
export type Evidence = typeof Evidence.Type;

/** A fact the architecture rests on, with how it is known and since when. If it stops holding, what it supports is revisited. */
export const Finding = Schema.TaggedStruct("Finding", { claim: Text, evidence: Evidence, date: Day });
export type Finding = typeof Finding.Type;

/** Where a possibility belongs, for the catalog and the docs' use cases. */
export const Area = Schema.Literals(["games", "web", "ai", "development", "operations", "hosting", "community", "world", "access", "platform"]);
export type Area = typeof Area.Type;

/**
 * What the architecture makes possible without planning it: kept, so no later choice closes it unknowingly, and to
 * test the primitives against: each one is built by someone's own code on what exists. `how` is the least that code
 * needs, `waitsFor` what has to come first.
 */
export const Possibility = Schema.TaggedStruct("Possibility", {
  area: Area,
  title: Text,
  story: Text,
  how: Schema.optionalKey(Text),
  waitsFor: Schema.optionalKey(Text),
});
export type Possibility = typeof Possibility.Type;

/**
 * A release worth reaching: the features it includes, and through them everything they need. Only what it includes
 * is built for it, and every decision governing that is settled before it, so nothing it ships must change after.
 */
export const Milestone = Schema.TaggedStruct("Milestone", { title: Text, story: Text });
export type Milestone = typeof Milestone.Type;

export const Node = Schema.Union([Principle, Primitive, Block, Feature, Decision, Retired, Finding, Possibility, Milestone]);
export type Node = typeof Node.Type;
export type Tag = Node["_tag"];

/** A block needs a primitive or block. */
export const Uses = Schema.TaggedStruct("Uses", {});
/** A feature is made real by a primitive or block. */
export const Realizes = Schema.TaggedStruct("Realizes", {});

/** A feature's acceptance drives it through this block, as its user would (a client, the CLI): the acceptance waits for it. */
export const AcceptedThrough = Schema.TaggedStruct("AcceptedThrough", {});
/** A milestone includes a feature, or an earlier milestone. */
export const Includes = Schema.TaggedStruct("Includes", {});
/** A decision shapes a node: it waits until the decision is settled. */
export const Governs = Schema.TaggedStruct("Governs", {});
/** An option, once selected, requires a node. */
export const Triggers = Schema.TaggedStruct("Triggers", { option: Text });
/** A retired concept lives on in a node. */
export const Becomes = Schema.TaggedStruct("Becomes", {});
/** An option of a decision contradicts a principle or another decision. */
export const Conflicts = Schema.TaggedStruct("Conflicts", { option: Text, because: Text });

/** A finding is a reason for a node: a decision, principle, block, primitive or feature. */
export const Supports = Schema.TaggedStruct("Supports", {});
/** A possibility is opened by a decision, block, primitive or feature. */
export const EnabledBy = Schema.TaggedStruct("EnabledBy", {});

export const Relation = Schema.Union([Uses, Realizes, AcceptedThrough, Includes, Governs, Triggers, Becomes, Conflicts, Supports, EnabledBy]);
export type Relation = typeof Relation.Type;

/** A node with its id, as the graphs hold it. */
export const Entry = Schema.Struct({ id: Text, node: Node });
export type Entry = typeof Entry.Type;

/** An edge between two ids. */
export const Edge = Schema.Struct({ from: Text, to: Text, relation: Relation });
export type Edge = typeof Edge.Type;

/** How a decision stands: derived from its selection, never written by hand. */
export const Status = Schema.Literals(["open", "proposed", "decided"]);
export type Status = typeof Status.Type;

export const status = (decision: Decision): Status => {
  if (decision.selected === undefined) return "open";
  return decision.selected.settled ? "decided" : "proposed";
};

/** A graph as data: Effect's `Graph.toSnapshot`, with each payload checked by its Schema. */
export const Snapshot = Schema.Struct({
  type: Schema.Literal("directed"),
  nodes: Schema.Array(Schema.Struct({ index: Schema.Int, data: Entry })),
  edges: Schema.Array(Schema.Struct({ index: Schema.Int, source: Schema.Int, target: Schema.Int, data: Relation })),
});
export type Snapshot = typeof Snapshot.Type;
