// A timer as a game writes one: a Subscription to a Schedule's Stream that its Model asks for only while it matters.
// Mounted on the runtime's Tree host, as `Mount.mount` mounts a game, with Effect's TestClock as the time.
import { describe, expect, test } from "bun:test";
import { Effect, Schedule, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Command, Component, Renderer, Subscription, UiSchema, type View } from "effect/ui";
import { hosted } from "./Mount.ts";
import { story } from "./testing.ts";
import * as Tree from "./Tree.ts";

const Message = UiSchema.TaggedEnum({ Started: {}, Ticked: {} });

/** A countdown from 3, started by a message, that ticks once a second until it reaches 0. */
const Countdown = Component.define({
  name: "Countdown",
  model: Schema.Struct({ remaining: Schema.Int, ticks: Schema.Int }),
  message: Message,
}).logic({
  init: () => ({ remaining: 0, ticks: 0 }),
  update: {
    Started: ($) => $.set({ remaining: 3, ticks: $.model.ticks }),
    Ticked: ($) => $.set({ remaining: $.model.remaining - 1, ticks: $.model.ticks + 1 }),
  },
  subscriptions: ({ model }) => [
    model.remaining > 0 && Subscription.make("countdown", Stream.fromSchedule(Schedule.spaced("1 second")).pipe(Stream.as(Message.Ticked()))),
  ],
});

/** A platform with no host service, for the test. */
interface Elements extends View.Elements {
  readonly Tags: {};
  readonly Host: never;
}
const vocabulary: View.Vocabulary<Elements> = { name: "Test", tags: {} };
const Game = hosted(Component.withElements(vocabulary))(Countdown).make({});

describe("a timer Subscription on the runtime's host", () => {
  test("ticks only while the Model asks for it", () =>
    Effect.runPromise(Effect.gen(function* () {
      const root = yield* Renderer.mount(Game, {}, Tree.container());
      yield* TestClock.adjust("10 seconds");
      // Nothing started it: no tick at all.
      expect(root.model()).toEqual({ remaining: 0, ticks: 0 });
      root.send(Message.Started());
      yield* TestClock.adjust("2 seconds");
      expect(root.model()).toEqual({ remaining: 1, ticks: 2 });
      yield* TestClock.adjust("1 minute");
      // At 0 the Model stops asking, and the Subscription stops with it: three ticks, then none.
      expect(root.model()).toEqual({ remaining: 0, ticks: 3 });
      root.send(Message.Started());
      yield* TestClock.adjust("1 minute");
      expect(root.model()).toEqual({ remaining: 0, ticks: 6 });
    }).pipe(Effect.scoped, Effect.provide([Renderer.layer(Tree.host(vocabulary.name)), TestClock.layer()]))));
});

// The countdown of the public skill (`game-structure.md`, Timers and countdowns), as a Story drives it.
const CountdownMessage = UiSchema.TaggedEnum({ StartRequested: {}, Ticked: {} });
class Announce extends Command.Service<Announce>()("countdown/Announce", { args: { text: Schema.String } }) {}
const SkillCountdown = Component.define({
  name: "Countdown",
  model: Schema.Struct({ remaining: Schema.Int }),
  message: CountdownMessage,
}).logic({
  init: () => ({ remaining: 0 }),
  update: {
    StartRequested: ($) => ($.model.remaining > 0 ? $ : $.set({ remaining: 10 }).run(Announce.make({ text: "10" }))),
    Ticked: ($) => {
      const remaining = $.model.remaining - 1;
      return $.set({ remaining }).run(Announce.make({ text: remaining === 0 ? "Go!" : `${remaining}` }));
    },
  },
  subscriptions: ({ model }) => [
    model.remaining > 0 &&
    Subscription.make("countdown", Stream.fromSchedule(Schedule.spaced("1 second")).pipe(Stream.as(CountdownMessage.Ticked()))),
  ],
});

describe("a timer in a Story", () => {
  test("ticks reach the rules only while the Model asks for the timer", () => {
    const end = story(SkillCountdown, { model: { remaining: 2 } }, (s) =>
      s.check(() => expect(s.subscriptions).toEqual(["countdown"]))
        .subscription("countdown", CountdownMessage.Ticked())
        .expectExact(Announce.make({ text: "1" }))
        .resolve(Announce, Component.noop)
        .subscription("countdown", CountdownMessage.Ticked())
        .expectExact(Announce.make({ text: "Go!" }))
        .resolve(Announce, Component.noop)
        .check(() => expect(s.subscriptions).toEqual([])));
    expect(end.model.remaining).toBe(0);
    // At 0 there is no timer to tick.
    expect(() => story(SkillCountdown, (s) => s.subscription("countdown", CountdownMessage.Ticked()))).toThrow(/countdown/);
  });

  test("a start while counting is ignored", () => {
    story(SkillCountdown, { model: { remaining: 5 } }, (s) => s.send(CountdownMessage.StartRequested()).expectNone());
  });
});
