import { describe, expect, test } from "bun:test";
import { Array, Effect, String } from "effect";
import { writer } from "./recordingFile.ts";

class DiskFull {
  toString() {
    return "java.io.IOException: No space left on device";
  }
}

/**
 * A file in memory that fails like a disk: `full` writes half of what it is given and then fails, as when
 * the space runs out in the middle of a write; `readOnly` refuses every call, writes and cuts alike; `uncut`
 * refuses cuts only.
 */
const disk = () => {
  const state = { text: "", full: false, readOnly: false, uncut: false, reports: [] as string[] };
  const refused = Effect.suspend(() => (state.readOnly ? Effect.fail(new DiskFull()) : Effect.void));
  const recording = writer({
    sink: {
      create: Effect.andThen(refused, Effect.sync(() => {
        state.text = "hello\n";
        return state.text.length;
      })),
      append: (lines) =>
        Effect.andThen(refused, Effect.suspend(() => {
          if (!state.full) {
            state.text += lines;
            return Effect.succeed(state.text.length);
          }
          state.text += String.slice(lines, 0, Math.floor(lines.length / 2));
          return Effect.fail(new DiskFull());
        })),
      truncate: (size) =>
        Effect.suspend(() =>
          state.readOnly || state.uncut ? Effect.fail(new DiskFull()) : Effect.sync(() => {
            state.text = String.slice(state.text, 0, size);
          })
        ),
    },
    retryTicks: 3,
    held: 40,
    report: (message) => state.reports.push(message),
  });
  /** The file's lines after `hello`; the last one is empty when the file ends in a whole line. */
  const lines = () => Array.drop(String.split(state.text, "\n"), 1);
  return { state, recording, lines };
};

const ticks = (flush: Effect.Effect<void>, count: number) => Effect.repeat(flush, { times: count - 1 });

describe("a recording's file", () => {
  test("holds every entry of a burst while it can write, however large", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      const burst = Array.map(Array.range(1, 20), (n) => `entry ${n} ${String.repeat("x", 20)}`);
      for (const line of burst) recording.add(line);
      yield* recording.flush;
      expect(lines()).toEqual([...burst, ""]);
      expect(state.reports).toEqual([]);
    })));

  test("ends in whole lines after a write that failed halfway, and writes those lines again once it can", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      recording.add("one");
      yield* recording.flush;
      state.full = true;
      recording.add("two");
      recording.add("three");
      yield* recording.flush;
      expect(state.reports).toEqual(["recording stopped: java.io.IOException: No space left on device; it resumes once it can write again"]);
      expect(lines()).toEqual(["one", ""]);
      state.full = false;
      recording.add("four");
      yield* ticks(recording.flush, 3);
      expect(state.reports).toContain("recording resumed");
      expect(lines()).toEqual(["one", "two", "three", "four", ""]);
    })));

  test("cuts a torn line before its next write when it could not at once", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      state.full = true;
      state.uncut = true;
      recording.add("one two three");
      yield* recording.flush;
      expect(lines()).toEqual(["one two"]);
      state.full = false;
      state.uncut = false;
      yield* ticks(recording.flush, 3);
      expect(lines()).toEqual(["one two three", ""]);
    })));

  test("lets the oldest entries go only while it cannot write, and says so each time", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      state.readOnly = true;
      yield* recording.flush;
      for (const n of Array.range(1, 6)) recording.add(`entry ${n} xxxx`);
      expect(state.reports).toEqual([
        "recording stopped: java.io.IOException: No space left on device; it resumes once it can write again",
        "recording lost its 2 oldest unwritten entries: it holds 40 characters at most while it cannot write",
        "recording lost its 2 oldest unwritten entries: it holds 40 characters at most while it cannot write",
      ]);
      state.readOnly = false;
      yield* ticks(recording.flush, 3);
      expect(lines()).toEqual(["entry 5 xxxx", "entry 6 xxxx", ""]);
    })));

  test("reports the entries it could not write when the bundle stops", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      recording.add("one");
      yield* recording.flush;
      state.full = true;
      recording.add("two");
      yield* recording.flush;
      recording.add("Unmounted");
      yield* recording.close;
      expect(state.reports).toContain("recording ended without its last 2 entries, which it could not write");
      expect(lines()).toEqual(["one", ""]);
    })));

  test("writes everything when the bundle stops, also after it resumed", () =>
    Effect.runPromise(Effect.gen(function* () {
      const { recording, lines, state } = disk();
      state.readOnly = true;
      recording.add("one");
      yield* recording.flush;
      state.readOnly = false;
      recording.add("Unmounted");
      yield* recording.close;
      expect(lines()).toEqual(["one", "Unmounted", ""]);
      expect(state.reports).toEqual([
        "recording stopped: java.io.IOException: No space left on device; it resumes once it can write again",
        "recording resumed",
      ]);
    })));
});
