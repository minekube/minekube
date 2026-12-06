import { decodeRecording } from "@minekube/paper/testing";
import { Schemas } from "@minekube/paper-types/schemas";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { Round, RoundMessage, ShowScore } from "./Round.ts";

const PlayerId = Schemas["java.util.UUID"];
const alex = PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const sam = PlayerId.make("77bfcc1c-1831-3a3c-84d6-63015aaf34af");

describe("Round rules", () => {
  test("each placed block scores a point for its player", () => {
    const story = Story.start(Round, {})
      .send(RoundMessage.PlacedBlock({ player: alex }))
      .expectExact(ShowScore.make({ player: alex, score: 1 }))
      .resolve(ShowScore, Component.noop)
      .send(RoundMessage.PlacedBlock({ player: alex }))
      .expectExact(ShowScore.make({ player: alex, score: 2 }))
      .resolve(ShowScore, Component.noop);
    expect(story.model.scores).toEqual({ [alex]: 2 });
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
describe("recorded sessions", () => {
  for (const recording of new Glob("recordings/*.ndjson").scanSync(root)) {
    test(recording, () =>
      Effect.runPromise(Effect.gen(function* () {
        const log = yield* Effect.promise(() => Bun.file(`${root}/${recording}`).text());
        const frames = yield* decodeRecording(log);
        const replay = Story.fromLog(Round, frames);
        expect(replay.divergence).toBeUndefined();
      })));
  }
});
