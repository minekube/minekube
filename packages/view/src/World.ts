import { Schema } from "effect";
import * as Environment from "./Environment.ts";

/**
 * The world stream: what a client sees, as the browser needs it to draw the same picture. A camera
 * bundle in a real client (`camera/camera.ts`) writes it, one JSON frame per line; the daemon
 * passes it through; the browser builds meshes from it with the models of the same JAR.
 *
 * Everything that only game code knows comes from the client: which faces of a block show next to
 * its neighbors (`Block.shouldRenderFace`, with its per-block exceptions such as glass next to
 * glass), light, tints, model offsets, and how a block state takes part in ambient occlusion. The
 * browser never keeps tables of blocks, so a new Minecraft version needs no change here.
 */

/** What every block state in the stream is, for lighting: `BlockModelLighter` and `LightCoordsUtil`. */
export const StateFacts = Schema.Struct({
  /** `BlockState.toString`: `Block{minecraft:oak_stairs}[facing=east,half=bottom,...]`. */
  state: Schema.String,
  lightEmission: Schema.Number,
  emissiveRendering: Schema.Boolean,
  solidRender: Schema.Boolean,
  lightPermeable: Schema.Boolean,
  /** `BlockState.getShadeBrightness`: 1 for most, 0.2 for blocks that darken their corners. */
  shadeBrightness: Schema.Number,
  /** `BlockState.isCollisionShapeFullBlock`, which decides whether a face is lit from beyond it. */
  fullBlock: Schema.Boolean,
});
export type StateFacts = typeof StateFacts.Type;

/** The stream starts (again): the client entered a world, by joining or changing dimension. Forget everything before. */
export const Hello = Schema.TaggedStruct("Hello", {
  version: Schema.String,
  dimension: Schema.String,
  minY: Schema.Number,
  height: Schema.Number,
});

/** New block states, numbered in order of appearance from 0: sections refer to them by number. */
export const States = Schema.TaggedStruct("States", { states: Schema.Array(StateFacts) });

/**
 * A 16 x 16 x 16 section at section coordinates `x`, `y`, `z`. Arrays have one entry per block,
 * index `(y * 16 + z) * 16 + x`, as the client stores them, or a single entry when every block has
 * the same (all air, full sky light).
 */
export const Section = Schema.TaggedStruct("Section", {
  x: Schema.Number,
  y: Schema.Number,
  z: Schema.Number,
  /** Block state numbers (see `States`), little-endian 16 bit. */
  blocks: Schema.Uint8ArrayFromBase64,
  /** Faces that show, one bit per direction in `Direction` order: down, up, north, south, west, east. */
  faces: Schema.Uint8ArrayFromBase64,
  /** Sky light in the high four bits, block light in the low four. */
  light: Schema.Uint8ArrayFromBase64,
  /** Tint colors (0xAARRGGBB) of tinted blocks: block index, then one color per tint index. */
  tints: Schema.Array(Schema.Array(Schema.Number)),
  /** Model offsets (`BlockState.getOffset`) of blocks that have one: block index, x, y, z. */
  offsets: Schema.Array(Schema.Array(Schema.Number)),
});
export type Section = typeof Section.Type;

/** The value of block `index` in a section array of `width` bytes per entry, single or full. */
export const at = (array: Uint8Array, index: number, width: 1 | 2 = 1): number => {
  const from = array.length === width ? 0 : index * width;
  return width === 1 ? array[from]! : array[from]! | (array[from + 1]! << 8);
};

/** `array` as a single entry when every entry is the same. */
export const compact = (array: Uint8Array, width: 1 | 2 = 1): Uint8Array => {
  for (let index = width; index < array.length; index++) if (array[index] !== array[index % width]) return array;
  return array.slice(0, width);
};

/** A section the client dropped. */
export const Unload = Schema.TaggedStruct("Unload", { x: Schema.Number, y: Schema.Number, z: Schema.Number });

/**
 * Where the client's eye is and how it projects: `CameraRenderState`, column-major matrices, sent
 * each tick it changes. `time` is the client's clock in milliseconds when it took the view, so a
 * browser can play views back smoothly between ticks however they arrive.
 */
export const View = Schema.TaggedStruct("View", {
  time: Schema.Number,
  position: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
  yaw: Schema.Number,
  pitch: Schema.Number,
  projection: Schema.Array(Schema.Number),
  viewRotation: Schema.Array(Schema.Number),
});
export type View = typeof View.Type;

/**
 * What changed in the light, fog and face shading, when it changes a pixel of the sections sent:
 * only the fields that did. The first after `Hello` has them all.
 */
export const Look = Schema.TaggedStruct("Look", { change: Environment.Change });

/** Once a second: the world's game time and time of day. Also says the client is still in a world. */
export const Tick = Schema.TaggedStruct("Tick", { gameTime: Schema.Number, dayTime: Schema.Number });

export const Frame = Schema.Union([Hello, States, Section, Unload, View, Look, Tick]);
export type Frame = typeof Frame.Type;

/** One frame as a line of the stream. */
export const FrameJson = Schema.fromJsonString(Frame);
