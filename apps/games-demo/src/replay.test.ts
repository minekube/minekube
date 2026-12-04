import { expect, test } from "bun:test";
import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";
import { Story } from "effect/ui/testing";
import { planEvent } from "./game";
import { Recorder, replay } from "./replay";
import { RoundMessage, SurvivalRound, survival } from "./survival";

test("the live handler and the Effect UI story drive the same round transition", () =>
  Effect.runPromise(Effect.gen(function* () {
    const checkpoint = {
      player: "Player",
      spawn: { world: "world", x: 0, y: 64, z: 0 },
      phase: "countdown",
      remaining: 0,
      wave: 1,
      settings: { countdown: 10, lootSeconds: 30 },
    } as const;
    const story = yield* Story.make(SurvivalRound, checkpoint);
    story.send(RoundMessage.TimerElapsed());
    expect(story.model.phase).toBe("loot");
    expect(story.model.remaining).toBe(29);
    const event = { _tag: "timer.elapsed", key: "sg.Player", value: JSON.stringify(checkpoint) } as const;
    const livePlan = yield* planEvent(survival, event);
    expect(livePlan.model).toEqual(story.model);
    story.emitted({ _tag: "ActionsPlanned", actions: livePlan.actions });

    const recorder = yield* Recorder;
    const trace = yield* recorder.begin(event);
    yield* trace.recordPlan(livePlan);
    yield* trace.acknowledge({ affected: 1 });
    yield* trace.finish("failed");
    const recording = yield* recorder.snapshot;
    expect(recording.steps[0]).toMatchObject({
      status: "failed",
      acknowledged: [{ affected: 1 }],
    });
    expect(yield* replay(recording, survival, 1)).toEqual({ compared: 1, withoutPlan: 0, dropped: 0 });
    const changed = yield* Effect.result(replay(recording, {
      "timer.elapsed": () => Effect.succeed({ ...livePlan, model: { ...story.model, remaining: 28 } }),
    }));
    expect(changed._tag).toBe("Failure");
  }).pipe(Effect.scoped, Effect.provide(Recorder.layer("survival")), Effect.provide(SecureRandom.layerWebCrypto))));

test("a late acknowledgement cannot change a retained step after eviction", () =>
  Effect.runPromise(Effect.gen(function* () {
    const recorder = yield* Recorder;
    const event = { _tag: "player.left", player: "Player", world: "world" } as const;
    const old = yield* recorder.begin(event);
    yield* Effect.forEach(Array.from({ length: 256 }), () => recorder.begin(event), {
      concurrency: "unbounded",
      discard: true,
    });
    yield* old.acknowledge({ affected: 1 });
    const recording = yield* recorder.snapshot;
    expect(recording.dropped).toBe(1);
    expect(recording.steps.map(({ sequence }) => sequence)).toEqual(Array.from({ length: 256 }, (_, i) => 2 + i));
    expect(recording.steps.every(({ acknowledged }) => acknowledged.length === 0)).toBe(true);
  }).pipe(Effect.provide(Recorder.layer("survival")), Effect.provide(SecureRandom.layerWebCrypto))));
