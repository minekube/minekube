import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { story } from "./testing.ts";

const Message = UiSchema.TaggedEnum({ Scored: {}, Reset: {} });
class Announce extends Command.Service<Announce>()("test/Announce", { args: { text: Schema.String } }) {}

const Score = Component.define({
  name: "Score",
  model: Schema.Struct({ points: Schema.Int }),
  message: Message,
}).logic({
  init: () => ({ points: 0 }),
  update: {
    Scored: ($) => ($.model.points + 1 === 3 ? $.evolve({ points: 3 }).run(Announce.make({ text: "won" })) : $.evolve({ points: $.model.points + 1 })),
    Reset: ($) => $.set({ points: 0 }),
  },
});

describe("story", () => {
  test("runs the steps and returns the last record", () => {
    expect(story(Score, (s) => s.send(Message.Scored()).send(Message.Scored())).model).toEqual({ points: 2 });
  });

  test("fails on a Command the last step left pending, which Story.start lets pass", () => {
    expect(() => story(Score, { model: { points: 2 } }, (s) => s.send(Message.Scored()))).toThrow(/Announce/);
  });

  test("passes once the story resolves what was issued", () => {
    const end = story(Score, { model: { points: 2 } }, (s) =>
      s.send(Message.Scored()).expectExact(Announce.make({ text: "won" })).resolve(Announce, Component.noop));
    expect(end.model).toEqual({ points: 3 });
  });

  test("starts from the given Model instead of init's", () => {
    expect(story(Score, { model: { points: 1 } }, (s) => s.send(Message.Scored())).model).toEqual({ points: 2 });
  });

  test("a failing expectation inside the steps fails the story", () => {
    expect(() => story(Score, (s) => s.check((current) => expect(current.model.points).toBe(1)))).toThrow();
  });
});
