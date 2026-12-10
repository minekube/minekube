/**
 * What follows from an architecture: the order to build it in, what each part waits for, what can be built now,
 * what another answer to a decision would change, and a Mermaid drawing.
 */
import { Array, Graph, Option, Order, Record, Schema, String } from "effect";
import { dual } from "effect/Function";
import { type Architecture, closure, layerOf, select } from "./Architecture.ts";
import * as Laws from "./Laws.ts";
import * as Layout from "./Layout.ts";
import * as Model from "./Model.ts";

/** Primitives and blocks, each after everything it needs. */
export const buildOrder = (architecture: Architecture): ReadonlyArray<Model.Entry> =>
  Array.reverse(Array.filter(Array.fromIterable(Graph.values(Graph.topo(architecture.dependencies))), (entry) => entry.node._tag === "Block" || entry.node._tag === "Primitive"));

const unsettled = (architecture: Architecture, id: string) =>
  Option.match(Option.fromNullishOr(architecture.nodes[id]), { onNone: () => false, onSome: (node) => node._tag === "Decision" && Model.status(node) !== "decided" });

/** The unsettled decisions (proposed or open) that govern `id` or anything it needs. */
export const blockers: {
  (id: string): (architecture: Architecture) => ReadonlyArray<string>;
  (architecture: Architecture, id: string): ReadonlyArray<string>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<string> => {
  const needed = new Set([id, ...Array.map(closure(architecture, id), (entry) => entry.id)]);
  const governing = Array.filter(architecture.edges, (edge) => edge.relation._tag === "Governs" && needed.has(edge.to));
  return Array.sort(Array.dedupe(Array.filter(Array.map(governing, (edge) => edge.from), (decision) => unsettled(architecture, decision))), Order.String);
});

/**
 * The unsettled decisions what opens a possibility waits on, through everything that needs; a decision that opens it
 * opens it through what it shapes, so that counts too.
 */
export const possibilityBlockers: {
  (id: string): (architecture: Architecture) => ReadonlyArray<string>;
  (architecture: Architecture, id: string): ReadonlyArray<string>;
} = dual(2, (architecture: Architecture, id: string): ReadonlyArray<string> => {
  const targets = (from: string, tag: Model.Relation["_tag"]) =>
    Array.map(Array.filter(architecture.edges, (edge) => edge.from === from && edge.relation._tag === tag), (edge) => edge.to);
  const enablers = Array.flatMap(targets(id, "EnabledBy"), (enabler) => [enabler, ...targets(enabler, "Governs")]);
  return Array.sort(Array.dedupe(Array.flatMap(enablers, (enabler) => blockers(architecture, enabler))), Order.String);
});

/** A node, and the unsettled decisions it waits on. */
export const Waiting = Schema.Struct({ id: Schema.String, on: Schema.Array(Schema.String) });
export type Waiting = typeof Waiting.Type;

export const Summary = Schema.Struct({
  counts: Schema.Record(Schema.String, Schema.Int),
  buildable: Schema.Array(Schema.String),
  waiting: Schema.Array(Waiting),
  features: Schema.Array(Schema.Struct({ ...Waiting.fields, ready: Schema.Boolean })),
  decisions: Schema.Array(Schema.Struct({ id: Schema.String, status: Model.Status, unblocks: Schema.Int })),
  /** Possibilities that what opens them still waits on a decision for; the others are possible on what is decided. */
  possibilities: Schema.Array(Waiting),
});
export type Summary = typeof Summary.Type;

const tags: ReadonlyArray<Model.Tag> = ["Principle", "Decision", "Primitive", "Block", "Feature", "Retired", "Finding", "Possibility", "Milestone"];

/** Everything a reader wants first: counts, what can be built now in order, what waits on which decision. */
export const summary = (architecture: Architecture): Summary => {
  const counts = Record.fromEntries(Array.map(tags, (tag) => [tag, Array.filter(architecture.entries, (entry) => entry.node._tag === tag).length] as const));
  const order = buildOrder(architecture);
  const buildable = Array.map(Array.filter(order, (entry) => blockers(architecture, entry.id).length === 0), (entry) => entry.id);
  const waiting = Array.flatMap(order, (entry): Array<Waiting> => {
    const on = blockers(architecture, entry.id);
    return on.length === 0 ? [] : [{ id: entry.id, on }];
  });
  const features = Array.map(Array.filter(architecture.entries, (entry) => entry.node._tag === "Feature"), (entry) => {
    const on = blockers(architecture, entry.id);
    return { id: entry.id, ready: on.length === 0, on };
  });
  const decisions = Array.flatMap(architecture.entries, ({ id, node }) => {
    if (node._tag !== "Decision") return [];
    const unblocks = Array.filter([...waiting, ...features], (item) => Array.contains(item.on, id)).length;
    return [{ id, status: Model.status(node), unblocks }];
  });
  const possibilities = Array.flatMap(architecture.entries, ({ id, node }): Array<Waiting> => {
    if (node._tag !== "Possibility") return [];
    const on = possibilityBlockers(architecture, id);
    return on.length === 0 ? [] : [{ id, on }];
  });
  return { counts, buildable, waiting, features, decisions, possibilities };
};

/** What another answer to a decision would change. */
export const WhatIf = Schema.Struct({
  decision: Schema.String,
  option: Schema.String,
  /** Nodes the option requires that the current selection does not. */
  adds: Schema.Array(Schema.String),
  /** Nodes the current selection requires that the option does not. */
  drops: Schema.Array(Schema.String),
  /** Laws the architecture would break, as it stands, with the option selected. */
  breaks: Schema.Array(Laws.Violation),
});
export type WhatIf = typeof WhatIf.Type;

/** What selecting `option` for `decision` would change: required nodes, and the laws it would break. */
export const whatIf: {
  (decision: string, option: string, laws: ReadonlyArray<Laws.Law>): (architecture: Architecture) => WhatIf;
  (architecture: Architecture, decision: string, option: string, laws: ReadonlyArray<Laws.Law>): WhatIf;
} = dual(4, (architecture: Architecture, decision: string, option: string, laws: ReadonlyArray<Laws.Law>): WhatIf => {
  const other = select(architecture, decision, option);
  const now = Laws.required(architecture);
  const then = Laws.required(other);
  const before = new Set(Array.map(Laws.violations(architecture, laws), (violation) => `${violation.law}:${violation.subject}`));
  return {
    decision,
    option,
    adds: Array.sort(Array.filter(Array.fromIterable(then), (id) => !now.has(id)), Order.String),
    drops: Array.sort(Array.filter(Array.fromIterable(now), (id) => !then.has(id)), Order.String),
    breaks: Array.filter(Laws.violations(other, laws), (violation) => !before.has(`${violation.law}:${violation.subject}`)),
  };
});

/** The dependency graph as Mermaid: features as stadiums, blocks as rectangles, primitives as hexagons. */
export const mermaid = (architecture: Architecture): string =>
  Graph.toMermaid(Graph.mutate(architecture.dependencies, (mutable) => {
    Graph.filterNodes(mutable, (entry) => entry.node._tag === "Feature" || Option.isSome(layerOf(entry.node)));
  }), {
    direction: "BT",
    nodeLabel: (entry) => Option.match(layerOf(entry.node), { onNone: () => entry.id, onSome: (layer) => `${entry.id} (${layer})` }),
    edgeLabel: (relation) => relation._tag,
    nodeShape: (entry) => {
      switch (entry.node._tag) {
        case "Feature":
          return "stadium";
        case "Primitive":
          return "hexagon";
        default:
          return "rectangle";
      }
    },
  });

const layerNames: Readonly<Record<Model.Layer, string>> = { 0: "primitives", 1: "runtimes", 2: "libraries", 3: "services and clients", 4: "stacks" };

const titleOf = (architecture: Architecture, id: string) =>
  Option.match(Option.fromNullishOr(architecture.nodes[id]), {
    onNone: () => id,
    onSome: (node) => ("title" in node ? `${node.title} (\`${id}\`)` : "question" in node ? `${node.question} (\`${id}\`)` : id),
  });

const list = (architecture: Architecture, ids: ReadonlyArray<string>) => (ids.length === 0 ? "nothing" : Array.join(Array.map(ids, (id) => titleOf(architecture, id)), ", "));

/** A heading and its lines as a list, or nothing when there are none. */
const section = (heading: string, lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.length === 0 ? [] : ["", `## ${heading}`, "", ...Array.map(lines, (line) => `- ${line}`)];

/** How a finding is known, in a few words. */
const evidenceOf = (evidence: Model.Evidence): string => {
  switch (evidence._tag) {
    case "Tested":
      return `tested, \`${evidence.file}\` "${evidence.name}"`;
    case "Measured":
      return `measured, \`${evidence.report}\``;
    case "Documented":
      return evidence.url;
    case "Read":
      return `read in ${evidence.where}`;
  }
};

/** Where a generated section starts and ends in a file that is otherwise written by hand. */
export interface Markers {
  readonly start: string;
  readonly end: string;
}

/** The section of an AGENTS.md generated from the graph: a block's brief. */
export const briefMarkers: Markers = {
  start: "<!-- brief: generated by `bun run architecture --scaffold` from the graph; change the graph, not this section -->",
  end: "<!-- /brief -->",
};

/** `text` with the section between `markers` replaced by `section`; `text` unchanged when it has no such section. */
export const replaceSection: {
  (markers: Markers, section: string): (text: string) => string;
  (text: string, markers: Markers, section: string): string;
} = dual(3, (text: string, markers: Markers, section: string): string => {
  const [before, rest] = String.split(text, markers.start);
  if (before === undefined || rest === undefined) return text;
  const [, after] = String.split(rest, markers.end);
  return after === undefined ? text : `${before}${markers.start}\n${section}\n${markers.end}${after}`;
});

/**
 * A block's brief, generated from the graph for whoever builds it: what it is, its package, what it may use and where
 * that lives, what of the old tree comes back and how, what governs it and what it waits on.
 */
export const brief: {
  (id: string): (architecture: Architecture) => Option.Option<string>;
  (architecture: Architecture, id: string): Option.Option<string>;
} = dual(2, (architecture: Architecture, id: string): Option.Option<string> => {
  const node = architecture.nodes[id];
  if (node === undefined || node._tag !== "Block") return Option.none();
  const targets = (tag: Model.Relation["_tag"]) => Array.map(Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === tag), (edge) => edge.to);
  const sources = (tag: Model.Relation["_tag"]) => Array.map(Array.filter(architecture.edges, (edge) => edge.to === id && edge.relation._tag === tag), (edge) => edge.from);
  const features = Array.filter(architecture.entries, (entry) => entry.node._tag === "Feature" && Array.some(closure(architecture, entry.id), (needed) => needed.id === id));
  const placeOf = (other: string) =>
    Option.match(Option.fromNullishOr(architecture.nodes[other]), {
      onNone: () => "",
      onSome: (found) =>
        found._tag === "Primitive"
          ? " (a primitive)"
          : found._tag === "Block" && found.at !== undefined
          ? ` (\`${Array.join(found.at, "`, `")}\`)`
          : found._tag === "Block" && found.origin._tag === "External"
          ? ` (the package \`${found.origin.package}\`)`
          : "",
    });
  const uses = targets("Uses");
  const origin = node.origin._tag === "New"
    ? ["- **Origin:** written new; nothing comes back from the old tree."]
    : node.origin._tag === "External"
    ? [`- **Origin:** the package \`${node.origin.package}\`.`]
    : [
      `- **Origin:** ${node.origin.change === "keep" ? "taken as it is" : "reworked"} from the old tree at \`${architecture.oldTree}\`: ${Array.join(Array.map(node.origin.paths, (path) => `\`${path}\``), ", ")}. Read it with \`git show ${architecture.oldTree}:<path>\`; bring back only what is still ideal.`,
    ];
  const waiting = blockers(architecture, id);
  const inside = (inner: string) => Array.some(node.at ?? [], (outer) => String.startsWith(`${outer}/`)(inner));
  const modules = Array.flatMap(architecture.entries, (entry) => {
    const other = entry.node;
    if (entry.id === id || other._tag !== "Block" || other.at === undefined) return [];
    return Array.map(Array.filter(other.at, inside), (inner) => `\`${Array.lastNonEmpty(String.split(inner, "/"))}\`: ${titleOf(architecture, entry.id)}. ${other.what}`);
  });
  // What shapes it, what it rests on and what it opens: its own and its decisions', where an agent at work there reads it.
  const governing = sources("Governs");
  const decisions = Array.flatMap(governing, (other) => {
    const found = architecture.nodes[other];
    if (found === undefined || found._tag !== "Decision") return [];
    const answer = found.selected === undefined ? "open" : `${found.selected.settled ? "" : "proposed: "}${found.options[found.selected.option]?.title ?? found.selected.option}`;
    return [`${found.question} (\`${other}\`): ${answer}`];
  });
  const about = new Set([id, ...governing]);
  const linked = (tag: "Supports" | "EnabledBy") =>
    Array.dedupe(Array.map(Array.filter(architecture.edges, (edge) => edge.relation._tag === tag && about.has(edge.to)), (edge) => edge.from));
  const findings = Array.flatMap(linked("Supports"), (other) => {
    const found = architecture.nodes[other];
    return found === undefined || found._tag !== "Finding" ? [] : [`${found.claim} (${evidenceOf(found.evidence)}, ${found.date})`];
  });
  const possibilities = Array.flatMap(linked("EnabledBy"), (other) => {
    const found = architecture.nodes[other];
    return found === undefined || found._tag !== "Possibility" ? [] : [`${found.title} (\`${other}\`)`];
  });
  return Option.some(Array.join([
    `# ${node.title}`,
    "",
    node.what,
    "",
    ...Array.flatMap(node.at ?? [], (path) => Option.match(packageName(path), { onNone: () => [], onSome: (name) => [`- **Package:** \`${name}\` (\`${path}\`)`] })),
    `- **Layer:** ${node.layer}, ${layerNames[node.layer]}. Runs on ${Array.join(node.runs, ", ")}.${node.policy === true ? " A policy, not a mechanism." : ""}`,
    ...origin,
    `- **May use only:** ${uses.length === 0 ? "nothing of ours" : Array.join(Array.map(uses, (other) => `${titleOf(architecture, other)}${placeOf(other)}`), ", ")}. Anything else is a change to the graph first.`,
    `- **Used by:** ${list(architecture, sources("Uses"))}.`,
    `- **Serves:** ${list(architecture, Array.map(features, (entry) => entry.id))}.`,
    `- **Status:** ${waiting.length === 0 ? "buildable now" : `waits on ${list(architecture, waiting)}`}.`,
    ...section("Decisions", decisions),
    ...section("Findings", findings),
    ...section(`Possible with it (how each is built: \`${catalogPath}\`)`, possibilities),
    ...section("Modules", modules),
    ...section("Layout", Layout.rulesFor(Array.contains(node.runs, "rust") ? "rust" : Array.contains(node.runs, "jvm") ? "kotlin" : "typescript")),
  ], "\n"));
});

/**
 * The npm name of the package at `path`, as Effect names its own: `packages/minekube` is `minekube` (as `effect`),
 * a family member `packages/<family>/<member>` is `@minekube/<family>-<member>` (as `@effect/platform-bun`), any
 * other package or service `@minekube/<name>`. None for a folder that is no TypeScript package.
 */
export const packageName = (path: string): Option.Option<string> => {
  const parts = String.split(path, "/");
  const [root, first, second] = parts;
  if (parts.length === 2 && root === "packages" && first === "minekube") return Option.some("minekube");
  if (parts.length === 3 && root === "packages" && first !== undefined && second !== undefined) return Option.some(`@minekube/${first}-${second}`);
  if (parts.length === 2 && (root === "packages" || root === "services") && first !== undefined) return Option.some(`@minekube/${first}`);
  return Option.none();
};

/** Whether a place is a file, a module of the package around it, rather than a folder. */
const isFile = (path: string) => /\.(ts|kt|rs)$/u.test(path);

/** Every block folder with its brief; a block that is one file is a module, briefed in its package's folder. */
export const scaffold = (architecture: Architecture): ReadonlyArray<{ readonly folder: string; readonly brief: string }> =>
  Array.flatMap(architecture.entries, ({ id, node }) =>
    node._tag !== "Block" || node.at === undefined
      ? []
      : Option.match(brief(architecture, id), {
        onNone: () => [],
        onSome: (text) => Array.map(Array.filter(node.at ?? [], (path) => !isFile(path)), (folder) => ({ folder, brief: text })),
      })
  );

/** The AGENTS.md of a folder: its brief, then whatever was written by hand below it. */
export const agentsFile: {
  (text: string): (existing: Option.Option<string>) => string;
  (existing: Option.Option<string>, text: string): string;
} = dual(2, (existing: Option.Option<string>, text: string): string =>
  Option.match(existing, {
    onNone: () => `${briefMarkers.start}\n${text}\n${briefMarkers.end}\n`,
    onSome: (current) => replaceSection(current, briefMarkers, text),
  }));


/** What a CLAUDE.md beside an AGENTS.md holds: only the import. */
export const claudeFile = "@AGENTS.md\n";

interface Folder {
  readonly children: Map<string, Folder>;
  label: string | undefined;
}

const folder = (): Folder => ({ children: new Map(), label: undefined });

/**
 * The tree the architecture lays out, every block at its place with its title and package, as text: what the repository
 * holds once everything is built. External packages have no place and are left out.
 */
export const tree = (architecture: Architecture): string => {
  const top = folder();
  for (const { id, node } of architecture.entries) {
    if (node._tag !== "Block") continue;
    for (const path of node.at ?? []) {
      const parts = String.split(path, "/");
      let at = top;
      for (const part of parts) {
        const next = at.children.get(part) ?? folder();
        at.children.set(part, next);
        at = next;
      }
      const name = Option.match(packageName(path), { onNone: () => "", onSome: (pkg) => ` · ${pkg}` });
      at.label = `${node.title}${name} · ${id} (${node.layer})`;
    }
  }
  const lines: Array<string> = [];
  const walk = (at: Folder, depth: number) => {
    for (const [name, child] of Array.sort(Array.fromIterable(at.children), Order.mapInput(Order.String, ([key]: readonly [string, Folder]) => key))) {
      const shown = `${String.repeat(depth)("  ")}${name}${child.children.size > 0 || !isFile(name) ? "/" : ""}`;
      lines.push(child.label === undefined ? shown : `${String.padEnd(32, " ")(shown)} ${child.label}`);
      walk(child, depth + 1);
    }
  };
  walk(top, 0);
  return Array.join(lines, "\n");
};

/** Where the generated tree sits in the root AGENTS.md. */
export const treeMarkers: Markers = { start: "<!-- tree: generated by `bun run architecture --scaffold`, do not edit -->", end: "<!-- /tree -->" };

/** `agents` with its generated tree replaced by the architecture's. */
export const withTree: {
  (architecture: Architecture): (agents: string) => string;
  (agents: string, architecture: Architecture): string;
} = dual(2, (agents: string, architecture: Architecture): string => replaceSection(agents, treeMarkers, `\`\`\`\n${tree(architecture)}\n\`\`\``));

/** Where `--scaffold` writes the catalog of possibilities. */
export const catalogPath = `${Layout.roots.architecture}/POSSIBILITIES.md`;

const areaNames: Readonly<Record<Model.Area, string>> = {
  games: "Games and worlds",
  web: "Browsers, phones and clients",
  ai: "AI and programs that play",
  development: "Building and testing games",
  operations: "Running servers",
  hosting: "Hosting as a business",
  community: "Communities, trust and federation",
  world: "Other games and the real world",
  access: "Accessibility and education",
  platform: "The platform itself",
};

/**
 * Every possibility by area: what someone experiences, the least their own code needs, what of ours it rests on and
 * which decision it still waits on. Generated, as the briefs are: the graph is the one source.
 */
export const catalog = (architecture: Architecture): string => {
  const all = Array.flatMap(architecture.entries, ({ id, node }) => (node._tag === "Possibility" ? [{ id, node }] : []));
  const areas = Array.flatMap(Record.toEntries(areaNames), ([area, name]) => {
    const inArea = Array.filter(all, ({ node }) => node.area === area);
    if (inArea.length === 0) return [];
    return ["", `## ${name}`, ...Array.flatMap(inArea, ({ id, node }) => {
      const enablers = Array.map(Array.filter(architecture.edges, (edge) => edge.from === id && edge.relation._tag === "EnabledBy"), (edge) => edge.to);
      const waits = possibilityBlockers(architecture, id);
      return [
        "",
        `### ${node.title} (\`${id}\`)`,
        "",
        node.story,
        ...(node.how === undefined ? [] : ["", `**How:** ${node.how}`]),
        "",
        `**Rests on:** ${list(architecture, enablers)}.${waits.length === 0 ? "" : ` **Waits on the decisions:** ${Array.join(Array.map(waits, (decision) => `\`${decision}\``), ", ")}.`}${node.waitsFor === undefined ? "" : ` **Waits for:** ${node.waitsFor}`}`,
      ];
    })];
  });
  return Array.join([
    "<!-- Generated by `bun run architecture --scaffold` from architecture/src/Possibilities.ts; do not edit. -->",
    "",
    "# What can be built on Minekube",
    "",
    `${all.length} things people could build, each with only their own code on what exists: the least it needs, and what of ours it rests on. If one needs a change to Minekube, the primitives are missing something; if many need the same, a lower one may be found.`,
    ...areas,
    "",
  ], "\n");
};
