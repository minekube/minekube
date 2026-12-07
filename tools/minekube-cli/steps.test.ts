/**
 * Steps as lines off a terminal: one when a step starts, one when it ends. A step that fails marks its line and
 * leaves the error, such as the API's reason for a full host, to the command as it is: no words of its own.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option, Schema } from "effect";
import { TestConsole } from "effect/testing";
import { step, StepsToStderr } from "./steps.ts";

class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()("Refused", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const reason = "The hosts that serve parkour are at capacity (4 of 4 instances); try again later";

/** What the step prints, and how it ends. */
const ran = <A, E>(effect: Effect.Effect<A, E>, stderr = false) =>
  Effect.runPromise(Effect.gen(function* () {
    const exit = yield* Effect.exit(effect.pipe(step({ title: "Deploy parkour" }), Effect.provideService(StepsToStderr, stderr)));
    return { exit, log: yield* TestConsole.logLines, error: yield* TestConsole.errorLines };
  }).pipe(Effect.provide(TestConsole.layer)));

describe("step", () => {
  test("a failed step marks its line and fails with the API's reason, word for word", () =>
    ran(Effect.fail(Refused.make({ reason }))).then(({ exit, log }) => {
      expect(log).toEqual(["Deploy parkour...", "✗ Deploy parkour"]);
      expect(Exit.findErrorOption(exit)).toEqual(Option.some(Refused.make({ reason })));
    }));

  test("with --json its lines go to stderr, so stdout holds only the JSON", () =>
    ran(Effect.succeed(1), true).then(({ log, error }) => {
      expect(log).toEqual([]);
      expect(error).toEqual(["Deploy parkour...", "✓ Deploy parkour"]);
    }));
});
