import { Schema } from "effect";
import * as Environment from "../../src/Environment.ts";

const Vec3 = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);

/**
 * What the oracle bundle (`oracle/scene.ts`) reports with its screenshot in `scene.json`: the
 * client's environment, clock, window and camera, and the tint and light of each block asked for.
 */
export const Report = Schema.Struct({
  ...Environment.Environment.fields,
  /** The client's clock when it took the screenshot. */
  time: Schema.Finite,
  window: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
  camera: Schema.Struct({ position: Vec3, projection: Schema.Array(Schema.Finite), viewRotation: Schema.Array(Schema.Finite) }),
  blocks: Schema.Array(Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    z: Schema.Finite,
    /** `BlockState.toString`: `Block{minecraft:oak_stairs}[facing=east,half=bottom,...]`. */
    state: Schema.String,
    tints: Schema.Array(Schema.Finite),
    light: Schema.Record(Schema.String, Schema.Finite),
  })),
});
export type Report = typeof Report.Type;
