import { Effect, Stream } from "effect";
import { Subscription } from "effect/ui";

// A view shown a part at a time. A large one's first render, built in one flush, holds the thread it runs on for as
// long as all of its parts take, and on a server that thread also lets players in. Shown a part a task, other tasks
// run between the parts.
//
// The consumer owns how many parts it shows, in its model, as with `Board`: `revealing` sends its message a task until
// all show, `next` counts one more, and its own view draws the first `shown` of its parts, each an `h.lazy` of its own:
//
//   subscriptions: ($) => [Reveal.revealing($.model.shown, parts.length, Message.Revealed())],
//   update: { Revealed: ($) => $.evolve({ shown: Reveal.next($.model.shown, parts.length) }) },
//   view: (h, model) => h.region(...Array.map(Array.take(parts, model.shown), (part) => part(h, model))),
//
// The parts are built in the consumer's own render, so `h.lazy` keeps them between its renders: a part shown already is
// not built again when the view renders for something else. Built in a headless child's `view` instead, they ran after
// the consumer's render had dropped what `h.lazy` kept, and every part was built again on every render.

/**
 * Gives the thread back until the tasks queued on it ran: a timer of no delay, where `Effect.yieldNow` (and
 * `Effect.sleep` of no time) would only let other fibers run within the same task.
 */
export const nextTask: Effect.Effect<void> = Effect.callback<void>((resume) => {
  // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- Effect.sleep of no time is Effect.yieldNow, and on a server any time is a tick.
  const timer = setTimeout(() => resume(Effect.void), 0);
  return Effect.sync(() => clearTimeout(timer));
});

/** Sends `message` a task while fewer than `count` parts show, and nothing once all do. */
export const revealing = <Msg>(shown: number, count: number, message: Msg) =>
  shown < count && Subscription.make("reveal", Stream.fromEffectRepeat(Effect.as(nextTask, message)));

/** One part more shown, up to `count`. */
export const next = (shown: number, count: number): number => Math.min(count, shown + 1);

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
