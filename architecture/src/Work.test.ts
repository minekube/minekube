import { expect, it } from "@effect/vitest";
import { Array, Effect, Option } from "effect";
import * as Architecture from "./Architecture.ts";
import * as Work from "./Work.ts";

// A key, a runtime on it, a service on the runtime, and a feature the service realizes; one retired concept.
const options = { chosen: { title: "c" }, other: { title: "o", tradeoff: "t" } };
const architecture = Architecture.make({
  oldTree: "test",
  nodes: {
    key: { _tag: "Primitive", title: "Key", what: "w" },
    runtime: { _tag: "Block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { _tag: "New" }, at: ["runtimes/runtime"] },
    service: { _tag: "Block", layer: 3, title: "Service", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["services/service"] },
    play: { _tag: "Feature", title: "Play", story: "s", acceptance: "services/service/play.test.ts" },
    old: { _tag: "Retired", title: "Old", where: ["apps/old"] },
    choice: { _tag: "Decision", question: "q", options, selected: { option: "chosen", why: "w", settled: true }, source: "test" },
  },
  uses: { runtime: ["key"], service: ["runtime"] },
  realizes: { play: ["service"] },
  governs: { choice: ["key", "runtime", "service"] },
  triggers: {},
  becomes: { old: ["runtime"] },
  conflicts: [],
  supports: {},
  enabledBy: {},
});

const tree = (parts: Partial<Record<keyof Work.Tree, ReadonlyArray<string>>>): Work.Tree => ({
  built: new Set(parts.built ?? []),
  storied: new Set(parts.storied ?? []),
  accepted: new Set(parts.accepted ?? []),
  lingering: new Set(parts.lingering ?? []),
});

const front = (state: Work.Tree, target: Option.Option<string> = Option.none()) =>
  Array.map(Work.next(architecture, state, target), (step) => `${step.kind} ${step.id} ${step.unblocks}`);

it.effect("on an empty tree, a feature's story comes first where it is the target, then the block that unblocks most", () =>
  Effect.sync(() => {
    expect(front(tree({}))).toEqual(["build runtime 2"]);
    expect(front(tree({}), Option.some("play"))).toEqual(["story play 0", "build runtime 2"]);
  }));

it.effect("a block is next once the blocks it needs are built, and a feature's acceptance once all of its are", () =>
  Effect.sync(() => {
    expect(front(tree({ built: ["runtime"], storied: ["play"] }))).toEqual(["build service 1"]);
    expect(front(tree({ built: ["runtime", "service"], storied: ["play"] }))).toEqual(["accept play 0"]);
    expect(front(tree({ built: ["runtime", "service"], storied: ["play"], accepted: ["play"] }))).toEqual([]);
  }));

it.effect("a retired concept whose paths remain is to delete", () =>
  Effect.sync(() => {
    expect(front(tree({ built: ["runtime", "service"], storied: ["play"], accepted: ["play"], lingering: ["old"] }))).toEqual(["delete old 0"]);
  }));
