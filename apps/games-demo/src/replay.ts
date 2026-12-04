import { Clock, Context, Effect, Layer, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { GamePlan, planEvent, type GameHandlers } from "./game";
import { ActionResult, GameEvent } from "./generated-contract";
import { recordingSchema, recordingWindow } from "./recording-format";

export const Recording = recordingSchema(GameEvent, GamePlan);
export type Recording = typeof Recording.Type;
type Step = Recording["steps"][number];

interface RecordedStep {
  readonly recordPlan: (plan: GamePlan) => Effect.Effect<void>;
  readonly acknowledge: (result: ActionResult) => Effect.Effect<void>;
  readonly finish: (status: "completed" | "failed") => Effect.Effect<void>;
}

export class Recorder extends Context.Service<Recorder, {
  readonly begin: (event: GameEvent) => Effect.Effect<RecordedStep>;
  readonly snapshot: Effect.Effect<Recording>;
}>()("@minekube/games-demo/Recorder") {
  static layer(game: Recording["game"]) {
    return Layer.effect(Recorder, Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const id = yield* random.uuidV4();
      const history = yield* Ref.make<Recording>({ format: 1, id, game, dropped: 0, steps: [] });
      const begin = Effect.fn(function* (event: GameEvent) {
        const receivedAt = yield* Clock.currentTimeMillis;
        const sequence = yield* Ref.modify(history, (current) => {
          const sequence = current.dropped + current.steps.length + 1;
          const step: Step = { sequence, receivedAt, event, acknowledged: [], status: "pending" };
          const evicted = Number(current.steps.length === recordingWindow);
          return [sequence, {
            ...current, dropped: current.dropped + evicted, steps: [...current.steps.slice(evicted), step],
          }];
        });
        const update = (change: (step: Step) => Step) => Ref.update(history, (current) => {
          const index = sequence - current.dropped - 1;
          const step = current.steps[index];
          return step === undefined ? current : {
            ...current, steps: current.steps.with(index, change(step)),
          };
        });
        return {
          recordPlan: (plan: GamePlan) => update((step) => ({ ...step, plan })),
          acknowledge: (result: ActionResult) => update((step) => ({
            ...step, acknowledged: [...step.acknowledged, result],
          })),
          finish: (status: "completed" | "failed") => update((step) => ({ ...step, status })),
        };
      });
      return Recorder.of({ begin, snapshot: Ref.get(history) });
    }));
  }
}

const samePlan = Schema.toEquivalence(GamePlan);

/** Compare recorded plans with the supplied game code. There is deliberately no action executor here. */
export const replay = Effect.fn(function* (recording: Recording, handlers: GameHandlers, through?: number) {
  if (through !== undefined && (through <= recording.dropped || through > recording.dropped + recording.steps.length)) {
    return yield* Effect.fail(new Error(`Event ${through} is outside the retained recording`));
  }
  let compared = 0;
  let withoutPlan = 0;
  for (const [index, step] of recording.steps.entries()) {
    if (step.sequence !== recording.dropped + index + 1) {
      return yield* Effect.fail(new Error(`Invalid sequence in recording: ${step.sequence}`));
    }
    if (through !== undefined && step.sequence > through) break;
    if (step.plan === undefined) {
      withoutPlan++;
      continue;
    }
    const current = yield* planEvent(handlers, step.event).pipe(
      Effect.mapError((cause) => new Error(`Event ${step.sequence} (${step.event._tag}) produced an invalid plan`, { cause })),
    );
    if (!samePlan(current, step.plan)) {
      const expected = JSON.stringify(step.plan);
      const actual = JSON.stringify(current);
      return yield* Effect.fail(new Error(
        `Replay diverged at event ${step.sequence} (${step.event._tag})\nRecorded: ${expected}\nCurrent:  ${actual}`,
      ));
    }
    compared++;
  }
  return { compared, withoutPlan, dropped: recording.dropped };
});
