import { expect, it } from "@effect/vitest";
import { Array, Effect, Option } from "effect";
import * as Architecture from "../src/Architecture.ts";
import * as Work from "../src/Work.ts";

// A key, a runtime on it, a service on the runtime, and a feature the service realizes; one retired concept.
const options = { chosen: { title: "c" }, other: { title: "o", tradeoff: "t" } };
const architecture = Architecture.make({
  oldTree: "test",
  nodes: {
    key: { _tag: "Primitive", title: "Key", what: "w" },
    runtime: { _tag: "Block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { _tag: "New" }, at: ["runtimes/runtime"] },
    service: { _tag: "Block", layer: 3, title: "Service", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["services/service"] },
    play: { _tag: "Feature", title: "Play", story: "s" },
    old: { _tag: "Retired", title: "Old", where: ["apps/old"] },
    pinned: { _tag: "Finding", claim: "Pinned", evidence: { _tag: "Tested", file: "architecture/evidence/Pinned.test.ts", name: "n" }, date: "2026-12-10" },
    choice: { _tag: "Decision", question: "q", options, selected: { option: "chosen", why: "w", settled: true }, source: "test" },
  },
  uses: { runtime: ["key"], service: ["runtime"] },
  realizes: { play: ["service"] },
  includes: {},
  acceptedThrough: { play: ["runtime"] },
  governs: { choice: ["key", "runtime", "service"] },
  triggers: {},
  becomes: { old: ["runtime"] },
  conflicts: [],
  supports: { pinned: ["runtime"] },
  enabledBy: {},
});

const tree = (parts: Partial<Record<keyof Work.Tree, ReadonlyArray<string>>>): Work.Tree => ({
  built: new Set(parts.built ?? []),
  specified: new Set(parts.specified ?? []),
  accepted: new Set(parts.accepted ?? []),
  documented: new Set(parts.documented ?? []),
  lingering: new Set(parts.lingering ?? []),
  waiting: new Set(parts.waiting ?? []),
});

const front = (state: Work.Tree, target: Option.Option<string> = Option.none()) =>
  Array.map(Work.next(architecture, state, target), (step) => `${step.kind} ${step.id} ${step.unblocks}`);

it.effect("a feature's acceptance comes first once what it is driven through is built, before the blocks left", () =>
  Effect.sync(() => {
    expect(front(tree({}), Option.some("play"))).toEqual(["build runtime 2"]);
    expect(front(tree({ built: ["runtime"] }), Option.some("play"))).toEqual(["accept play 0", "build service 1"]);
  }));

it.effect("a block is next once the blocks it needs are built, and a feature's acceptance once all of its are", () =>
  Effect.sync(() => {
    expect(front(tree({ built: ["runtime"], specified: ["play"] }))).toEqual(["build service 1"]);
    expect(front(tree({ built: ["runtime", "service"], specified: ["play"] }))).toEqual(["pass play 0"]);
    expect(front(tree({ built: ["runtime", "service"], specified: ["play"], accepted: ["play"] }))).toEqual(["document play 0"]);
    expect(front(tree({ built: ["runtime", "service"], specified: ["play"], accepted: ["play"], documented: ["play"] }))).toEqual([]);
  }));

it.effect("a docs page covers the ids its front matter names, and nothing from its body", () =>
  Effect.sync(() => {
    expect(Work.covers("---\ntitle: Play\ncovers: [play, other]\n---\n\ncovers: [body]\n")).toEqual(["play", "other"]);
    expect(Work.covers("---\ntitle: Play\n---\n")).toEqual([]);
    expect(Work.covers("covers: [play]\n")).toEqual([]);
  }));

it.effect("a learning test waiting in evidence moves once a block it supports is built", () =>
  Effect.sync(() => {
    expect(front(tree({ waiting: ["pinned"] }))).toEqual(["build runtime 2"]);
    expect(front(tree({ built: ["runtime"], specified: ["play"], waiting: ["pinned"] }))).toEqual(["build service 1", "move pinned 0"]);
  }));

it.effect("a milestone scopes the work to what it includes, and an unsettled decision in scope comes first", () =>
  Effect.sync(() => {
    const open = Architecture.make({
      oldTree: "test",
      nodes: {
        key: { _tag: "Primitive", title: "Key", what: "w" },
        runtime: { _tag: "Block", layer: 1, title: "Runtime", what: "w", runs: ["jvm"], origin: { _tag: "New" }, at: ["runtimes/runtime"] },
        later: { _tag: "Block", layer: 3, title: "Later", what: "w", runs: ["bun"], origin: { _tag: "New" }, at: ["services/later"] },
        play: { _tag: "Feature", title: "Play", story: "s" },
        chat: { _tag: "Feature", title: "Chat", story: "s" },
        first: { _tag: "Milestone", title: "First", story: "s" },
        choice: { _tag: "Decision", question: "q", options, source: "test" },
        laterChoice: { _tag: "Decision", question: "q", options, source: "test" },
      },
      uses: { runtime: ["key"], later: ["runtime"] },
      realizes: { play: ["runtime"], chat: ["later"] },
      includes: { first: ["play"] },
      governs: { choice: ["runtime"], laterChoice: ["later"] },
      triggers: {},
      becomes: {},
      conflicts: [],
      supports: {},
      enabledBy: {},
    });
    const steps = Array.map(Work.next(open, tree({}), Option.some("first")), (step) => `${step.kind} ${step.id}`);
    expect(steps).toEqual(["decide choice", "build runtime"]);
  }));

it.effect("a retired concept whose paths remain is to delete", () =>
  Effect.sync(() => {
    expect(front(tree({ built: ["runtime", "service"], specified: ["play"], accepted: ["play"], documented: ["play"], lingering: ["old"] }))).toEqual(["delete old 0"]);
  }));
