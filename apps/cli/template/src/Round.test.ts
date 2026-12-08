import { decodeRecording, story } from "@minekube/paper/testing";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { PlayerId, Round, RoundMessage, ShowScore } from "./Round.ts";

const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const sam = PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");

describe("Round rules", () => {
  // `story` ends with a check: a Command still pending when the steps end, such as one the last message issued, fails.
  test("each placed block scores a point for its player", () => {
    const end = story(Round, (s) =>
      s.send(RoundMessage.PlacedBlock({ player: alex }))
        .expectExact(ShowScore.make({ player: alex, score: 1 }))
        .resolve(ShowScore, Component.noop)
        .send(RoundMessage.PlacedBlock({ player: alex }))
        .expectExact(ShowScore.make({ player: alex, score: 2 }))
        .resolve(ShowScore, Component.noop));
    expect(end.model.scores).toEqual({ [alex]: 2 });
  });

  test("a round can start anywhere: from a Model given instead of init's", () => {
    const end = story(Round, { model: { scores: { [sam]: 9 } } }, (s) =>
      s.send(RoundMessage.PlacedBlock({ player: sam }))
        .expectExact(ShowScore.make({ player: sam, score: 10 }))
        .resolve(ShowScore, Component.noop));
    expect(end.model.scores).toEqual({ [sam]: 10 });
  });

  test("scores never mix up players, in any order", () => {
    Story.explore(Round, {}, {
      messages: [RoundMessage.PlacedBlock({ player: alex }), RoundMessage.PlacedBlock({ player: sam })],
      transition: ({ before, after, message }) => {
        for (const player of [alex, sam]) {
          const scored = message.player === player ? 1 : 0;
          expect(after.scores[player] ?? 0).toBe((before.scores[player] ?? 0) + scored);
        }
      },
      depth: 4,
    });
  });
});

// Sessions recorded on the server, copied into recordings/, replay through today's rules.
const root = `${import.meta.dir}/..`;
const recordings = [...new Glob("recordings/*.ndjson").scanSync(root)];
describe("recorded sessions", () => {
  // When `mk dev` stops, it names the newest recording someone played: copy that one here.
  if (recordings.length === 0) test.todo("a played session in recordings/");
  for (const recording of recordings) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* Effect.promise(() => Bun.file(`${root}/${recording}`).text());
        const frames = yield* decodeRecording(log);
        const replay = Story.fromLog(Round, frames);
        expect(replay.divergence).toBeUndefined();
        // A recording nobody played has no messages, and would prove nothing.
        expect(replay.replayed).toBeGreaterThan(0);
      })));
  }
});
