/** Learning tests: how @effect/vitest behaves on Bun, which the decision `testing` rests on. */
import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

describe("@effect/vitest on Bun", () => {
  it.effect("it.effect runs on Bun with a TestClock", () =>
    Effect.gen(function* () {
      expect(navigator.userAgent).toMatch(/^Bun\//);
      const fiber = yield* Effect.forkChild(Effect.sleep(Duration.hours(1)).pipe(Effect.as("woke")));
      yield* TestClock.adjust(Duration.hours(1));
      const woke = yield* Fiber.join(fiber);
      expect(woke).toBe("woke");
    }));

  // Passes while its body fails; Vitest fails the run with "Expect test to fail" once it passes.
  it.effect.fails("it.effect.fails passes while the story still fails", () => Effect.sync(() => expect("not built").toBe("built")));
});
