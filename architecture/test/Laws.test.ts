import { expect, it } from "@effect/vitest";
import { Array, Effect, Exit } from "effect";
import * as Architecture from "../src/Architecture.ts";
import * as Laws from "../src/Laws.ts";
import * as Report from "../src/Report.ts";

// A small architecture that satisfies every law; each test below breaks it in one place.
const options = { chosen: { title: "c" }, other: { title: "o", tradeoff: "t" } };
const decided = { _tag: "Decision", question: "q", options, selected: { option: "chosen", why: "w", settled: true }, source: "test" } as const;
const proposed = { ...decided, selected: { ...decided.selected, settled: false } } as const;

const nodes = {
  rule: { _tag: "Principle", title: "Rule", statement: "s", source: "test" },
  key: { _tag: "Primitive", title: "Key", what: "w" },
  runtime: { _tag: "Block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { _tag: "New" }, at: ["runtimes/runtime"] },
  service: { _tag: "Block", layer: 3, title: "Service", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["services/service"] },
  play: { _tag: "Feature", title: "Play", story: "s" },
  choice: decided,
} as const;

const lawful = Architecture.make({
  oldTree: "test",
  nodes,
  uses: { runtime: ["key"], service: ["runtime"] },
  realizes: { play: ["service"] },
  includes: {},
  governs: { choice: ["key", "runtime", "service"] },
  triggers: {},
  becomes: {},
  conflicts: [],
  supports: {},
  enabledBy: {},
});

const names = (architecture: Architecture.Architecture) => Array.map(Laws.violations(architecture, Laws.structural), (violation) => violation.law);

it.effect("a lawful architecture has no violations, decodes by its Schemas, and check succeeds", () =>
  Effect.gen(function* () {
    expect(names(lawful)).toEqual([]);
    yield* Architecture.validate(lawful);
    yield* Laws.check(lawful, Laws.structural);
  }));

it.effect("a cycle breaks acyclic, and check fails with it", () =>
  Effect.gen(function* () {
    const cyclic = Architecture.make({
      oldTree: "test",
      nodes: {
        key: { _tag: "Primitive", title: "Key", what: "w" },
        a: { _tag: "Block", layer: 2, title: "A", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/a"] },
        b: { _tag: "Block", layer: 2, title: "B", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/b"] },
        play: { _tag: "Feature", title: "Play", story: "s" },
        choice: decided,
      },
      uses: { a: ["b", "key"], b: ["a"] },
      realizes: { play: ["a"] },
      includes: {},
      governs: { choice: ["key", "a", "b"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(cyclic)).toEqual(["acyclic"]);
    const exit = yield* Effect.exit(Laws.check(cyclic, Laws.structural));
    expect(Exit.isFailure(exit)).toBe(true);
  }));

it.effect("a block no feature needs breaks minimal; an ungoverned one breaks accountable", () =>
  Effect.sync(() => {
    const extra = Architecture.make({
      oldTree: "test",
      nodes: { ...nodes, unused: { _tag: "Block", layer: 2, title: "Unused", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/unused"] } },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(extra)).toEqual(["minimal", "accountable"]);
  }));

it.effect("a block an option requires is lawful while the option is selected, and unused once another is", () =>
  Effect.sync(() => {
    const triggered = Architecture.make({
      oldTree: "test",
      nodes: { ...nodes, extra: { _tag: "Block", layer: 2, title: "Extra", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/extra"] } },
      uses: { runtime: ["key"], service: ["runtime"], extra: ["key"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service"] },
      triggers: { choice: { chosen: ["extra"] } },
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(triggered)).toEqual([]);
    const other = Report.whatIf(triggered, "choice", "other", Laws.structural);
    expect(other.drops).toEqual(["extra"]);
    expect(Array.map(other.breaks, (violation) => violation.law)).toEqual(["minimal", "accountable"]);
  }));

it.effect("a feature on nothing that runs breaks grounded", () =>
  Effect.sync(() => {
    const floating = Architecture.make({
      oldTree: "test",
      nodes: {
        idea: { _tag: "Block", layer: 3, title: "Idea", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["services/idea"] },
        play: { _tag: "Feature", title: "Play", story: "s" },
        choice: decided,
      },
      uses: {},
      realizes: { play: ["idea"] },
      includes: {},
      governs: { choice: ["idea"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(floating)).toEqual(["grounded"]);
  }));

it.effect("a selection without an alternative breaks justified", () =>
  Effect.sync(() => {
    const alone = Architecture.make({
      oldTree: "test",
      nodes: { ...nodes, choice: { ...decided, options: { chosen: { title: "c" } } } },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(alone)).toEqual(["justified"]);
  }));

it.effect("a settled selection against a principle breaks consistent; a proposed one, or another option, does not", () =>
  Effect.sync(() => {
    const contradiction = (choice: typeof decided | typeof proposed) =>
      Architecture.make({
        oldTree: "test",
        nodes: { ...nodes, choice },
        uses: { runtime: ["key"], service: ["runtime"] },
        realizes: { play: ["service"] },
        includes: {},
        governs: { choice: ["key", "runtime", "service"] },
        triggers: {},
        becomes: {},
        conflicts: [{ decision: "choice", option: "chosen", against: "rule", because: "they disagree" }],
        supports: {},
        enabledBy: {},
      });
    expect(names(contradiction(decided))).toEqual(["consistent"]);
    expect(names(contradiction(proposed))).toEqual([]);
    expect(names(Architecture.select(contradiction(decided), "choice", "other"))).toEqual([]);
  }));

it.effect("keeping a retired path unchanged breaks superseded", () =>
  Effect.sync(() => {
    const kept = Architecture.make({
      oldTree: "test",
      nodes: {
        ...nodes,
        runtime: { _tag: "Block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { _tag: "Old", change: "keep", paths: ["apps/runtime"] }, at: ["runtimes/runtime"] },
        old: { _tag: "Retired", title: "Old", where: ["apps/runtime/Legacy.kt"] },
      },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service"] },
      triggers: {},
      becomes: { old: ["runtime"] },
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(kept)).toEqual(["superseded"]);
  }));

it.effect("a module of the core that uses a platform breaks contained", () =>
  Effect.sync(() => {
    const leaky = Architecture.make({
      oldTree: "test",
      nodes: {
        ...nodes,
        core: { _tag: "Block", layer: 2, title: "Core", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/core"] },
        paper: { _tag: "Block", layer: 2, title: "Paper", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/platform/paper"] },
        transfer: { _tag: "Block", layer: 2, title: "Transfer", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["packages/core/src/Transfer.ts"] },
      },
      uses: { runtime: ["key"], service: ["runtime", "core", "transfer"], core: ["key"], paper: ["core"], transfer: ["paper"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service", "core", "paper", "transfer"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    expect(names(leaky)).toEqual(["contained"]);
  }));

it.effect("a possibility opened by an undecided decision breaks possible", () =>
  Effect.sync(() => {
    const early = Architecture.make({
      oldTree: "test",
      nodes: {
        ...nodes,
        later: { _tag: "Possibility", area: "platform", title: "Later", story: "s" },
        known: { _tag: "Finding", claim: "c", evidence: { _tag: "Documented", url: "https://example.com" }, date: "2026-12-10" },
      },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      includes: {},
      governs: { choice: ["key", "runtime", "service"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: { known: ["choice"] },
      enabledBy: { later: ["choice"] },
    });
    expect(names(early)).toEqual([]);
    expect(names(Architecture.select(early, "choice", "chosen"))).toEqual(["possible"]);
  }));

// What the type checker refuses: `bun run check` fails if any of these compiles.
const spec = { oldTree: "test", nodes, uses: {}, realizes: { play: ["service"] }, includes: {}, governs: { choice: ["key"] }, triggers: {}, becomes: {}, conflicts: [], supports: {}, enabledBy: {} } as const;

export const refused = [
  // @ts-expect-error Every finding supports something.
  Architecture.make({ ...spec, nodes: { ...nodes, known: { _tag: "Finding", claim: "c", evidence: { _tag: "Read", where: "w" }, date: "2026-12-10" } } }),
  // @ts-expect-error A layer-1 block cannot use a layer-3 one.
  Architecture.make({ ...spec, uses: { runtime: ["service"] } }),
  // @ts-expect-error Every feature must be realized.
  Architecture.make({ ...spec, realizes: {} }),
  // @ts-expect-error A feature is realized by blocks and primitives that exist.
  Architecture.make({ ...spec, realizes: { play: ["nowhere"] } }),
  // @ts-expect-error A decision governs at least one node.
  Architecture.make({ ...spec, governs: { choice: [] } }),
  // @ts-expect-error A selection names one of the decision's own options.
  Architecture.make({ ...spec, nodes: { ...nodes, choice: { ...decided, selected: { option: "missing", why: "w", settled: true } } } }),
  // @ts-expect-error An option triggers only for its own decision's options.
  Architecture.make({ ...spec, triggers: { choice: { missing: ["key"] } } }),
  // @ts-expect-error A conflict names an option of its decision.
  Architecture.make({ ...spec, conflicts: [{ decision: "choice", option: "missing", against: "rule", because: "b" }] }),
  // @ts-expect-error A node's shape is its Schema's: a block has a layer.
  Architecture.make({ ...spec, nodes: { ...nodes, runtime: { _tag: "Block", title: "R", what: "w", runs: ["jvm"], origin: { _tag: "New" } } } }),
];
