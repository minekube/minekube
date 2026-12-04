import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { decodeRecording } from "./testing.ts";

describe("decodeRecording", () => {
  test("reads entries that carry the shared tick, as Recording writes them", () =>
    Effect.runPromise(Effect.gen(function* () {
      const recording = [
        JSON.stringify({ _tag: "Hello", version: 2, host: "server" }),
        JSON.stringify({ _tag: "Hello", version: 2, host: "native", tick: 1200 }),
      ].join("\n");
      const frames = yield* decodeRecording(recording);
      expect(frames.map((frame) => frame._tag)).toEqual(["Hello", "Hello"]);
    })));
});
