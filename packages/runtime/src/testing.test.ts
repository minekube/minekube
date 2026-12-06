import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { decodeRecording } from "./testing.ts";

describe("decodeRecording", () => {
  test("reads entries that carry the shared tick, as Recording writes them", () =>
    Effect.runPromise(Effect.gen(function* () {
      const lines = yield* Effect.forEach(
        [{ _tag: "Hello", version: 2, host: "server" }, { _tag: "Hello", version: 2, host: "native", tick: 1200 }],
        (frame) => Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(frame),
        { concurrency: 1 },
      );
      const frames = yield* decodeRecording(Array.join(lines, "\n"));
      expect(Array.map(frames, (frame) => frame._tag)).toEqual(["Hello", "Hello"]);
    })));
});
