import { Schema } from "effect";
import { ActionResult } from "./generated-contract";

export const recordingWindow = 256;

export const planSchema = <A extends Schema.Top>(action: A) => Schema.Struct({
  actions: Schema.Array(action),
  model: Schema.optionalKey(Schema.Json),
});

export const recordingSchema = <Event extends Schema.Top, Plan extends Schema.Top>(event: Event, plan: Plan) =>
  Schema.Struct({
    format: Schema.Literal(1),
    id: Schema.String.check(Schema.isUUID(4)),
    game: Schema.Literals(["sign", "survival"]),
    dropped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    steps: Schema.Array(Schema.Struct({
      sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      receivedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      event,
      plan: Schema.optionalKey(plan),
      acknowledged: Schema.Array(ActionResult),
      status: Schema.Literals(["pending", "completed", "failed"]),
    })).check(Schema.isMaxLength(recordingWindow)),
  });

// A read-only viewer can display fields supplied by other targets. Execution and
// comparison still require the generated contract for the target that recorded them.
const TaggedPayload = Schema.StructWithRest(
  Schema.Struct({ _tag: Schema.NonEmptyString }),
  [Schema.Record(Schema.String, Schema.Json)],
);
export const PortableRecording = recordingSchema(TaggedPayload, planSchema(TaggedPayload)).check(
  Schema.makeFilter(({ dropped, steps }) =>
    steps.every(({ sequence }, index) => sequence === dropped + index + 1) || "Invalid event sequence"),
);
export type PortableRecording = typeof PortableRecording.Type;
