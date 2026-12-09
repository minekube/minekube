import { expect, test } from "bun:test";
import { Array, Effect, Exit } from "effect";
import * as Architecture from "./Architecture.ts";
import * as Laws from "./Laws.ts";

// A small architecture that satisfies every law; each test below breaks it in one place.
const decided = {
  kind: "decision",
  status: "decided",
  question: "q",
  chosen: "c",
  why: "w",
  alternatives: [{ option: "o", rejected: "r" }],
  source: "test",
} as const;

const lawful = Architecture.make({
  nodes: {
    rule: { kind: "principle", title: "Rule", statement: "s", source: "test" },
    key: { kind: "primitive", title: "Key", what: "w" },
    runtime: { kind: "block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { from: "new" } },
    service: { kind: "block", layer: 3, title: "Service", what: "w", runs: ["bun"], origin: { from: "new" } },
    play: { kind: "feature", title: "Play", story: "s" },
    choice: decided,
  },
  uses: { runtime: ["key"], service: ["runtime"] },
  realizes: { play: ["service"] },
  governs: { choice: ["key", "runtime", "service"] },
  becomes: {},
  conflicts: [],
});

const names = (architecture: Architecture.Architecture) => Array.map(Laws.violations(architecture, Laws.structural), (violation) => violation.law);

test("a lawful architecture has no violations, and check succeeds", () =>
  Effect.runPromise(Effect.gen(function* () {
    expect(names(lawful)).toEqual([]);
    yield* Laws.check(lawful, Laws.structural);
  })));

test("a cycle breaks acyclic, and check fails with it", () =>
  Effect.runPromise(Effect.gen(function* () {
    const cyclic = Architecture.make({
      nodes: {
        key: { kind: "primitive", title: "Key", what: "w" },
        a: { kind: "block", layer: 2, title: "A", what: "w", runs: ["bun"], origin: { from: "new" } },
        b: { kind: "block", layer: 2, title: "B", what: "w", runs: ["bun"], origin: { from: "new" } },
        play: { kind: "feature", title: "Play", story: "s" },
        choice: decided,
      },
      uses: { a: ["b", "key"], b: ["a"] },
      realizes: { play: ["a"] },
      governs: { choice: ["key", "a", "b"] },
      becomes: {},
      conflicts: [],
    });
    expect(names(cyclic)).toEqual(["acyclic"]);
    const exit = yield* Effect.exit(Laws.check(cyclic, Laws.structural));
    expect(Exit.isFailure(exit)).toBe(true);
  })));

test("a block no feature needs breaks minimal; an ungoverned one breaks accountable", () =>
  Effect.runPromise(Effect.sync(() => {
    const extra = Architecture.make({
      nodes: { ...lawful.nodes, unused: { kind: "block", layer: 2, title: "Unused", what: "w", runs: ["bun"], origin: { from: "new" } } },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      governs: { choice: ["key", "runtime", "service"] },
      becomes: {},
      conflicts: [],
    });
    expect(names(extra)).toEqual(["minimal", "accountable"]);
  })));

test("a feature on nothing that runs breaks grounded", () =>
  Effect.runPromise(Effect.sync(() => {
    const floating = Architecture.make({
      nodes: {
        idea: { kind: "block", layer: 3, title: "Idea", what: "w", runs: ["bun"], origin: { from: "new" } },
        play: { kind: "feature", title: "Play", story: "s" },
        choice: decided,
      },
      uses: {},
      realizes: { play: ["idea"] },
      governs: { choice: ["idea"] },
      becomes: {},
      conflicts: [],
    });
    expect(names(floating)).toEqual(["grounded"]);
  })));

test("two settled rulings in conflict break consistent; a proposed one does not", () =>
  Effect.runPromise(Effect.sync(() => {
    const contradiction = (status: "decided" | "proposed") =>
      Architecture.make({
        nodes: { ...lawful.nodes, choice: { ...decided, status } },
        uses: { runtime: ["key"], service: ["runtime"] },
        realizes: { play: ["service"] },
        governs: { choice: ["key", "runtime", "service"] },
        becomes: {},
        conflicts: [{ between: ["choice", "rule"], because: "they disagree" }],
      });
    expect(names(contradiction("decided"))).toEqual(["consistent"]);
    expect(names(contradiction("proposed"))).toEqual([]);
  })));

test("keeping a retired path unchanged breaks superseded", () =>
  Effect.runPromise(Effect.sync(() => {
    const kept = Architecture.make({
      nodes: {
        ...lawful.nodes,
        runtime: { kind: "block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { from: "old", change: "keep", paths: ["apps/runtime"] } },
        old: { kind: "retired", title: "Old", where: ["apps/runtime/Legacy.kt"] },
      },
      uses: { runtime: ["key"], service: ["runtime"] },
      realizes: { play: ["service"] },
      governs: { choice: ["key", "runtime", "service"] },
      becomes: { old: ["runtime"] },
      conflicts: [],
    });
    expect(names(kept)).toEqual(["superseded"]);
  })));

// What the type checker refuses: `bun run check` fails if any of these compiles.
export const refused = [
  Architecture.make({
    nodes: lawful.nodes,
    // @ts-expect-error A layer-1 block cannot use a layer-3 one.
    uses: { runtime: ["service"] },
    realizes: { play: ["service"] },
    governs: { choice: ["key"] },
    becomes: {},
    conflicts: [],
  }),
  Architecture.make({
    nodes: lawful.nodes,
    uses: {},
    // @ts-expect-error Every feature must be realized.
    realizes: {},
    governs: { choice: ["key"] },
    becomes: {},
    conflicts: [],
  }),
  Architecture.make({
    nodes: lawful.nodes,
    uses: {},
    // @ts-expect-error A feature is realized by blocks and primitives that exist.
    realizes: { play: ["nowhere"] },
    governs: { choice: ["key"] },
    becomes: {},
    conflicts: [],
  }),
  Architecture.make({
    nodes: lawful.nodes,
    uses: {},
    realizes: { play: ["service"] },
    // @ts-expect-error A decision governs at least one node.
    governs: { choice: [] },
    becomes: {},
    conflicts: [],
  }),
];
