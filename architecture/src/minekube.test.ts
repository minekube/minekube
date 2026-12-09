import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array, Effect, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Laws from "./Laws.ts";
import { minekube, OldTree } from "./minekube.ts";
import { principleLaws } from "./principles.ts";
import * as Report from "./Report.ts";

test("Minekube's architecture satisfies every law", () => Effect.runPromise(Laws.check(minekube, Laws.all(principleLaws))));

test("every path a block takes from the old tree exists there", () =>
  Effect.runPromise(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const files = yield* spawner.lines(ChildProcess.make("git", ["ls-tree", "-r", "--name-only", OldTree]));
    const exists = (path: string) => Array.some(files, (file) => file === path || String.startsWith(`${path}/`)(file));
    const taken = Array.flatMap(minekube.entries, ({ node }) => {
      if (node.kind === "block" && node.origin.from === "old") return node.origin.paths;
      if (node.kind === "retired") return node.where;
      return [];
    });
    expect(Array.filter(taken, (path) => !exists(path))).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))));

test("the build order puts everything after what it needs", () =>
  Effect.runPromise(Effect.sync(() => {
    const order = Array.map(Report.buildOrder(minekube), (entry) => entry.id);
    const position = new Map(Array.map(order, (id, index) => [id, index] as const));
    const late = Array.filter(minekube.edges, (edge) => edge.relation === "uses" && (position.get(edge.to) ?? -1) > (position.get(edge.from) ?? -1));
    expect(late).toEqual([]);
  })));
