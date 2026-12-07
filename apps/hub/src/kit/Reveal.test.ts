import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as Host from "../world/Host.ts";
import * as World from "../world/World.ts";
import * as Reveal from "./Reveal.ts";

// A view shown a part at a time, as the hall shows its own: the parts come one a task, and once shown, a part is not
// built again when the view renders for something else, as an `h.lazy` part should not be.

const Message = UiSchema.TaggedEnum({ Revealed: {}, Bumped: {} });
const Model = Schema.Struct({ shown: Schema.Int, bumps: Schema.Int });

const built = { first: 0, second: 0 };
const first = (h: World.H<typeof Message.Type>) => (built.first++, h.box.from(0, 0, 0).to(0, 0, 0).block("minecraft:stone"));
const second = (h: World.H<typeof Message.Type>) => (built.second++, h.box.from(1, 0, 0).to(1, 0, 0).block("minecraft:stone"));
const parts = [first, second];

const Revealing = Component.withElements(World.vocabulary)({ name: "Revealing", model: Model, message: Message }).make({
  init: () => ({ shown: 0, bumps: 0 }),
  update: {
    Revealed: ($) => $.evolve({ shown: Reveal.next($.model.shown, parts.length) }),
    Bumped: ($) => $.evolve({ bumps: $.model.bumps + 1 }),
  },
  subscriptions: ($) => [Reveal.revealing($.model.shown, parts.length, Message.Revealed())],
  view: (h, model) => h.region(...Array.map(Array.take(parts, model.shown), (part) => h.lazy(part))),
});

describe("Reveal", () => {
  test("shows its parts one a task, and builds a part shown already no more when the view renders again", () => {
    built.first = 0;
    built.second = 0;
    const commits: Array<number> = [];
    const world = Host.make((changes) => void commits.push(changes.length));
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const root = yield* Renderer.mount(Revealing, {}, world.container);
      yield* Reveal.shown(() => commits.length);
      expect(world.blockAt(0, 0, 0)).toBe(world.blockAt(1, 0, 0));
      // One part a commit, one a task.
      expect(commits).toEqual([1, 1]);
      expect(built).toEqual({ first: 1, second: 1 });
      for (const _ of Array.range(1, 3)) {
        root.send(Message.Bumped());
        yield* Effect.sleep("5 millis");
      }
      expect(root.model()?.bumps).toBe(3);
      expect(built).toEqual({ first: 1, second: 1 });
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point: the view, mounted on its own host.
    }).pipe(Effect.provide(Renderer.layer(world.host)))));
  });
});
