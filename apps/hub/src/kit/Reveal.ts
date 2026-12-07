import { Effect, Schema, Stream } from "effect";
import { Component, Subscription, UiSchema } from "effect/ui";

// A view shown a part at a time. A large one's first render, built in one flush, holds the thread it runs on for as
// long as all of its parts take, and on a server that thread also lets players in. Shown a part a task, other tasks
// run between the parts. Headless: it counts, the consumer draws the first `shown` of its parts:
//
//   Reveal(h, { props: { count: parts.length }, view: ({ shown }) => h.region(...Array.map(Array.take(parts, shown), (part) => part(h))) })
//
// A part not shown yet is best not built either, and each one an `h.lazy` of its own: a part shown already is not
// built again when the next one comes.

/**
 * Gives the thread back until the tasks queued on it ran: a timer of no delay, where `Effect.yieldNow` (and
 * `Effect.sleep` of no time) would only let other fibers run within the same task.
 */
export const nextTask: Effect.Effect<void> = Effect.callback<void>((resume) => {
  // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Effect.sleep of no time is Effect.yieldNow, and on a server any time is a tick.
  const timer = setTimeout(() => resume(Effect.void), 0);
  return Effect.sync(() => clearTimeout(timer));
});

const Message = UiSchema.TaggedEnum({ Revealed: {} });

/** `count` parts, one more shown a task from none. */
export const Reveal = Component.define({
  name: "Reveal",
  props: Schema.Struct({ count: Schema.Int }),
  model: Schema.Struct({ shown: Schema.Int }),
  message: Message,
}).make({
  init: () => ({ shown: 0 }),
  update: { Revealed: ($) => $.evolve({ shown: Math.min($.props.count, $.model.shown + 1) }) },
  subscriptions: ({ model, props }) => [
    model.shown < props.count && Subscription.make("reveal", Stream.fromEffectRepeat(Effect.as(nextTask, Message.Revealed()))),
  ],
  parts: (_p, model) => ({ shown: model.shown }),
});

/**
 * Waits until a view revealing its parts shows them all, for a test without a server: until `changes`, a count of
 * what its hosts were given (commits, operations), stays the same over five looks 5 ms apart. A part comes a task.
 */
export const shown = (changes: () => number): Effect.Effect<void> =>
  Effect.gen(function* () {
    let last = -1;
    let quiet = 0;
    while (quiet < 5) {
      yield* Effect.sleep("5 millis");
      const now = changes();
      quiet = now === last ? quiet + 1 : 0;
      last = now;
    }
  });
