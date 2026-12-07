// Where a bundle's view renders: a Tree that only keeps it, or a surface of the bundle's own, acquired in the
// mount's Scope and released when the bundle unmounts.
import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Ref, Schema } from "effect";
import { Component, View } from "effect/ui";
import { hosted, render } from "./Mount.ts";
import * as Supervisor from "./Supervisor.ts";
import * as Tree from "./Tree.ts";

/** A platform with no elements and no host service: its views are text. */
interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: never;
}
const vocabulary: View.Vocabulary<Elements> = { name: "Test", tags: {} };
const define = Component.withElements(vocabulary);

const Greeting = Component.define({ name: "Greeting", model: Schema.Struct({}), message: Schema.Never }).logic({ init: () => ({}), update: {} });
const Game = hosted(define)(Greeting).make({ view: () => View.text("hello") });

/** The Supervisor's restart reports, which nothing here reads. */
const quiet = Supervisor.ReportRestart.toLayer(Effect.succeed(() => Effect.void));

describe("Mount.render", () => {
  test("renders a view on the surface a bundle brings, and closes the surface's Scope when the bundle unmounts", () =>
    Effect.runPromise(Effect.gen(function* () {
      const released = yield* Ref.make(false);
      const container = Tree.container();
      const view = Effect.acquireRelease(
        Effect.succeed({ renderer: Tree.host(vocabulary.name), container }),
        () => Ref.set(released, true),
      );
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point of what it renders.
      const fiber = yield* Effect.forkChild(render({ define, component: Game, props: {}, view }).pipe(Effect.provide(quiet)));
      yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => container.children.length > 0, times: 100 }));
      expect(container.children[0]?.text).toBe("hello");
      const before = yield* Ref.get(released);
      expect(before).toBe(false);
      yield* Fiber.interrupt(fiber);
      const after = yield* Ref.get(released);
      expect(after).toBe(true);
    })));
});
