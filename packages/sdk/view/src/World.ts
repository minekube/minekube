import { Schema } from "effect";
import { dual } from "effect/Function";
import * as Environment from "./Environment.ts";
import * as Sprite from "./Sprite.ts";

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

/** The fluid of a block state (`FluidModel`): its section layer and sprites, as the atlas names them. */
export const FluidFacts = Schema.Struct({
  /** `ChunkSectionLayer`: `TRANSLUCENT` for water, `SOLID` for lava. */
  layer: Sprite.Layer,
  still: Schema.String,
  flowing: Schema.String,
  /** Drawn on sides next to glass or leaves instead of the flowing sprite. */
  overlay: Schema.NullOr(Schema.String),
});
export type FluidFacts = typeof FluidFacts.Type;

/** What every block state in the stream is, for lighting: `BlockModelLighter` and `LightCoordsUtil`. */
export const StateFacts = Schema.Struct({
  /** `BlockState.toString`: `Block{minecraft:oak_stairs}[facing=east,half=bottom,...]`. */
  state: Schema.String,
  lightEmission: Schema.Finite,
  emissiveRendering: Schema.Boolean,
  solidRender: Schema.Boolean,
  lightPermeable: Schema.Boolean,
  /** `BlockState.getShadeBrightness`: 1 for most, 0.2 for blocks that darken their corners. */
  shadeBrightness: Schema.Finite,
  /** `BlockState.isCollisionShapeFullBlock`, which decides whether a face is lit from beyond it. */
  fullBlock: Schema.Boolean,
  /** Its fluid, for blocks of water or lava and waterlogged ones. */
  fluid: Schema.optionalKey(FluidFacts),
});
export type StateFacts = typeof StateFacts.Type;

/** The stream starts (again): the client entered a world, by joining or changing dimension. Forget everything before. */
export const Hello = Schema.TaggedStruct("Hello", {
  version: Schema.String,
  dimension: Schema.String,
  minY: Schema.Finite,
  height: Schema.Finite,
});

/** New block states, numbered in order of appearance from 0: sections refer to them by number. */
export const States = Schema.TaggedStruct("States", { states: Schema.Array(StateFacts) });

/**
 * A 16 x 16 x 16 section at section coordinates `x`, `y`, `z`. Arrays have one entry per block,
 * index `(y * 16 + z) * 16 + x`, as the client stores them, or a single entry when every block has
 * the same (all air, full sky light).
 */
export const Section = Schema.TaggedStruct("Section", {
  x: Schema.Finite,
  y: Schema.Finite,
  z: Schema.Finite,
  /** Block state numbers (see `States`), little-endian 16 bit. */
  blocks: Schema.Uint8ArrayFromBase64,
  /** Faces that show, one bit per direction in `Direction` order: down, up, north, south, west, east. */
  faces: Schema.Uint8ArrayFromBase64,
  /** Sky light in the high four bits, block light in the low four. */
  light: Schema.Uint8ArrayFromBase64,
  /** Tint colors (0xAARRGGBB) of tinted blocks: block index, then one color per tint index. */
  tints: Schema.Array(Schema.Array(Schema.Finite)),
  /** Model offsets (`BlockState.getOffset`) of blocks that have one: block index, x, y, z. */
  offsets: Schema.Array(Schema.Array(Schema.Finite)),
  /**
   * Fluid blocks with a face that shows (`FluidRenderer.tesselate`), 40 bytes each, little-endian:
   * block index (u16); faces that show (u8, a bit per direction in `Direction` order); flags (u8:
   * 1 flowing, 2 the top also drawn from below, 4 << side for the overlay sprite on the north,
   * south, west, east side); heights of the north-west, south-west, south-east and north-east corners
   * (f32, before the top lowers them by 0.001); the flow's sine and cosine, a quarter each (f32);
   * tint (u32, 0xAARRGGBB or -1); light of the top and sides, and of the bottom (u32, packed).
   */
  fluids: Schema.optionalKey(Schema.Uint8ArrayFromBase64),
});
export type Section = typeof Section.Type;

/** The value of block `index` in a section array of `width` bytes per entry, single or full. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per block and per light sample in the mesher's inner loops, where dual's dispatch is not wanted
export const at = (array: Uint8Array, index: number, width: 1 | 2 = 1): number => {
  const from = array.length === width ? 0 : index * width;
  return width === 1 ? array[from] : array[from] | (array[from + 1] << 8);
};

/** `array` as a single entry when every entry is the same. */
export const compact: {
  (width?: 1 | 2): (array: Uint8Array) => Uint8Array;
  (array: Uint8Array, width?: 1 | 2): Uint8Array;
} = dual((args) => args[0] instanceof Uint8Array, (array: Uint8Array, width: 1 | 2 = 1): Uint8Array => {
  for (let index = width; index < array.length; index++) if (array[index] !== array[index % width]) return array;
  return array.slice(0, width);
});

/** A section the client dropped. */
export const Unload = Schema.TaggedStruct("Unload", { x: Schema.Finite, y: Schema.Finite, z: Schema.Finite });

/**
 * Where the client's eye is and how it projects: `CameraRenderState`, column-major matrices, sent
 * each tick it changes. `time` is the client's clock in milliseconds when it took the view, so a
 * browser can play views back smoothly between ticks however they arrive.
 */
export const View = Schema.TaggedStruct("View", {
  time: Schema.Finite,
  position: Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]),
  yaw: Schema.Finite,
  pitch: Schema.Finite,
  projection: Schema.Array(Schema.Finite),
  viewRotation: Schema.Array(Schema.Finite),
});
export type View = typeof View.Type;

/**
 * What changed in the light, fog and face shading, when it changes a pixel of the sections sent:
 * only the fields that did. The first after `Hello` has them all.
 */
export const Look = Schema.TaggedStruct("Look", { change: Environment.Change });

/**
 * Once a second, and when the game stops or goes on: the world's game time and time of day. Also
 * says the client is still in a world. `time` is the client's clock in milliseconds at that tick
 * and `rate` how many game ticks go by a millisecond (0 while the game is frozen), so a browser can
 * tell the game time in between, as the client draws clouds with it (`gameTicks`).
 */
export const Tick = Schema.TaggedStruct("Tick", {
  gameTime: Schema.Finite,
  dayTime: Schema.Finite,
  time: Schema.optionalKey(Schema.Finite),
  rate: Schema.optionalKey(Schema.Finite),
});
export type Tick = typeof Tick.Type;

/**
 * The game time with the part of a tick gone by at client time `time`, from the last `Tick`: as
 * the client's `gameTime` plus `worldPartialTicks`, which is a whole tick while the game is frozen.
 * Between two `Tick`s a second apart, it goes on at `rate`.
 */
export const gameTicks: {
  (time: number): (tick: Tick) => number;
  (tick: Tick, time: number): number;
} = dual(2, (tick: Tick, time: number): number =>
  tick.rate === undefined || tick.time === undefined ? tick.gameTime
    : tick.rate === 0 ? tick.gameTime + 1
    : tick.gameTime + Math.max(0, (time - tick.time) * tick.rate));

/**
 * A part of an entity model (`ModelPart`): its faces and the pose it starts from. Parts come in the
 * order the client draws them, each after its parent.
 */
export const Part = Schema.Struct({
  /** The parent's index in the model, -1 for the root. */
  parent: Schema.Finite,
  /** `ModelPart.getInitialPose`: x, y, z (in pixels), xRot, yRot, zRot (radians), xScale, yScale, zScale. */
  pose: Schema.Array(Schema.Finite),
  /**
   * Its cubes' faces (`ModelPart.Polygon`), 32-bit floats, little-endian: the normal, then four
   * corners of x, y, z (in pixels) and u, v (as a fraction of the texture).
   */
  faces: Schema.Uint8ArrayFromBase64,
});
export type Part = typeof Part.Type;

/** An entity model's geometry (the tree of a `ModelPart` root), sent once. */
export const Model = Schema.Struct({ parts: Schema.Array(Part) });
export type Model = typeof Model.Type;

/** One side of a `BlendFunction`: factors and operation by their client names (`SRC_ALPHA`, `ADD`). */
export const Blend = Schema.Tuple([Schema.String, Schema.String, Schema.String]);

/**
 * How the client draws a submitted model (`RenderType` and its `RenderPipeline`): the texture, the
 * shader and its defines, culling, blending, depth, and the layering transform the client applies
 * to the model-view matrix, as a matrix (column-major).
 */
export const RenderType = Schema.Struct({
  name: Schema.String,
  /** `Sampler0`: a texture (`minecraft:textures/entity/pig/pig_temperate.png`) or a sprite atlas. */
  texture: Schema.NullOr(Schema.String),
  /** `GlintSampler`: the enchantment glint drawn over it (`minecraft:textures/misc/enchanted_glint_item.png`). */
  glint: Schema.optionalKey(Schema.String),
  /** The textures of its other samplers by name: `Sampler1` of the End portal (`minecraft:textures/entity/end_portal.png`). */
  samplers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The vertex shader, `minecraft:core/entity`. */
  shader: Schema.String,
  defines: Schema.Record(Schema.String, Schema.String),
  flags: Schema.Array(Schema.String),
  cull: Schema.Boolean,
  blend: Schema.NullOr(Schema.Struct({ color: Blend, alpha: Blend })),
  /** `CompareOp` by name, `GREATER_THAN_OR_EQUAL`: the client's depth is reversed too. */
  depthTest: Schema.NullOr(Schema.String),
  depthWrite: Schema.Boolean,
  depthBias: Schema.Tuple([Schema.Finite, Schema.Finite]),
  lightmap: Schema.Boolean,
  overlay: Schema.Boolean,
  layering: Schema.Array(Schema.Finite),
  /** Its quads are drawn far to near (`sortOnUpload`), each draw on its own. */
  sort: Schema.optionalKey(Schema.Boolean),
});
export type RenderType = typeof RenderType.Type;

/**
 * Baked quads (`BakedQuad`) of an item or block model that share a render type, sprite, tint index
 * and light emission (`BakedQuad.MaterialInfo`).
 */
export const QuadGroup = Schema.Struct({
  renderType: Schema.Finite,
  /**
   * The atlas sprite, `minecraft:item/apple` or `minecraft:block/stone`; for text the texture of the
   * client's font page, `minecraft:default/0`, sent as a `Texture`.
   */
  sprite: Schema.String,
  /** Which of the submit's tint layers colors these quads, -1 for none. */
  tintIndex: Schema.Finite,
  /** Block and sky light the quads give themselves (0 to 15). */
  emission: Schema.Finite,
  /** The quads' own color (0xAARRGGBB), times the submit's: a glyph's, its shadow's, a text background's. */
  color: Schema.optionalKey(Schema.Finite),
  /** Where the sprite is in the client's atlas (u0, v0, u1, v1): the glint is laid out over the atlas. */
  atlas: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite])),
  /**
   * 32-bit floats, little-endian, per quad: the normal of its direction, then four corners of x, y,
   * z (in blocks) and u, v (as a fraction of the sprite).
   */
  faces: Schema.Uint8ArrayFromBase64,
});
export type QuadGroup = typeof QuadGroup.Type;

/**
 * The quads of an item (`ItemFeatureRenderer.Submit`), a block model (`BlockModelFeatureRenderer.Submit`)
 * or a text (`TextFeatureRenderer.Submit`), sent once.
 */
export const Mesh = Schema.Struct({ groups: Schema.Array(QuadGroup) });
export type Mesh = typeof Mesh.Type;

/**
 * A texture the client made at runtime rather than read from its JAR: a player's skin or cape
 * downloaded from Mojang, as the client processed it (a `DynamicTexture`), or the glyphs of a font
 * page as the client stitched them (`FontTexture`).
 */
export const Texture = Schema.Struct({
  /** As render types name it: `minecraft:skins/0ee174b1...`. */
  name: Schema.String,
  width: Schema.Finite,
  height: Schema.Finite,
  /** Only this part changed (x, y, width, height); the pixels are of it, the rest stays. */
  region: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite])),
  /** One 0xAARRGGBB per pixel, row by row, 32-bit little-endian. */
  pixels: Schema.Uint8ArrayFromBase64,
});
export type Texture = typeof Texture.Type;

/**
 * New entity models, render types and item or block meshes, each numbered in order of appearance
 * from 0, like `States`, and the runtime textures new render types use.
 */
export const Models = Schema.TaggedStruct("Models", {
  models: Schema.Array(Model),
  renderTypes: Schema.Array(RenderType),
  meshes: Schema.optionalKey(Schema.Array(Mesh)),
  textures: Schema.optionalKey(Schema.Array(Texture)),
});

/**
 * One model an entity's renderer submitted (`ModelFeatureRenderer.Submit`), after `setupAnim`.
 * Its pose is relative to the entity's position.
 */
export const Submit = Schema.Struct({
  model: Schema.Finite,
  renderType: Schema.Finite,
  /**
   * The render type's texture matrix as the client had it this tick (`TextureTransform`, column-major),
   * when it is not the identity: the moving glint, the offset of a swirl.
   */
  textureMatrix: Schema.optionalKey(Schema.Array(Schema.Finite)),
  /** The sprite of the render type's atlas the model is drawn with (`minecraft:entity/chest/normal`). */
  sprite: Schema.optionalKey(Schema.String),
  /** `PoseStack.Pose`: the matrix (column-major, 16) and the normal matrix (9). */
  pose: Schema.Array(Schema.Finite),
  normal: Schema.Array(Schema.Finite),
  /** Packed light coordinates, as sections have them per block: block light times 16, sky light times 16 shifted by 16. */
  light: Schema.Finite,
  /** The color of the client's overlay texture at the submit's overlay coordinates (0xAARRGGBB): red when hurt. */
  overlay: Schema.Finite,
  /** The tint (0xAARRGGBB), -1 for none. */
  tint: Schema.Finite,
  /** Parts away from their initial pose: index, then the nine numbers of `Part.pose`. */
  poses: Schema.Array(Schema.Array(Schema.Finite)),
  /** Parts not drawn with their children (`visible` false). */
  hidden: Schema.Array(Schema.Finite),
  /** Parts whose own cubes are not drawn, only their children's (`skipDraw`). */
  skipped: Schema.Array(Schema.Finite),
});
export type Submit = typeof Submit.Type;

/** An item or block model an entity's renderer submitted. Its pose is relative to the entity's position. */
export const MeshSubmit = Schema.Struct({
  mesh: Schema.Finite,
  /**
   * The render type's texture matrix as the client had it this tick (`TextureTransform`, column-major),
   * when it is not the identity: the moving glint, the offset of a swirl.
   */
  textureMatrix: Schema.optionalKey(Schema.Array(Schema.Finite)),
  pose: Schema.Array(Schema.Finite),
  normal: Schema.Array(Schema.Finite),
  light: Schema.Finite,
  overlay: Schema.Finite,
  /** The color of every quad (0xAARRGGBB, -1 for none), times its tint layer when it has one. */
  tint: Schema.Finite,
  /** The tint layers (`tintLayers`): an item's dye, a potion's color, grass on a carried block. */
  tints: Schema.Array(Schema.Finite),
});
export type MeshSubmit = typeof MeshSubmit.Type;

/**
 * Quads a feature renderer of the client wrote this tick, as it wrote them: a shadow, flames, a
 * leash, a falling block, a beam. Triangles come as quads whose last two corners are one.
 */
export const Geometry = Schema.Struct({
  renderType: Schema.Finite,
  /** The atlas sprite the texture coordinates are a fraction of, when the render type draws from an atlas. */
  sprite: Schema.optionalKey(Schema.String),
  /**
   * Per vertex, 32-bit little-endian: x, y, z relative to the entity (float), u, v (float), color,
   * overlay color (0xAARRGGBB), light coordinates, then the normal (float x, y, z): 44 bytes.
   */
  vertices: Schema.Uint8ArrayFromBase64,
});
export type Geometry = typeof Geometry.Type;

/**
 * Where the client's animated sprites are (`SpriteContents.AnimationState`): name, frame (an index
 * into the frames of its `.mcmeta`) and ticks into that frame, when the texture tick count was `tick`.
 */
export const Animations = Schema.TaggedStruct("Animations", {
  tick: Schema.Finite,
  sprites: Schema.Array(Schema.Tuple([Schema.String, Schema.Finite, Schema.Finite])),
});
export type Animations = typeof Animations.Type;

/**
 * The client's count of texture ticks at its time `time`, going on at `rate` ticks a millisecond
 * (the client ticks textures once in each frame it draws, at most 20 times a second; 0 while ticks
 * are frozen or the game is paused). Sent only when the count strays from that.
 */
export const Animate = Schema.TaggedStruct("Animate", { tick: Schema.Finite, time: Schema.Finite, rate: Schema.Finite });
export type Animate = typeof Animate.Type;

/** An entity or block entity as the client would draw it this tick. */
export const Entity = Schema.Struct({
  /** `e<entity id>`, or `b<x>,<y>,<z>` for a block entity. */
  id: Schema.String,
  position: Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]),
  submits: Schema.Array(Submit),
  /** Items, blocks and text it draws: held, carried, on the ground, in a frame, a name tag. */
  meshes: Schema.optionalKey(Schema.Array(MeshSubmit)),
  /** What else its renderer submitted, as vertices. */
  geometry: Schema.optionalKey(Schema.Array(Geometry)),
});
export type Entity = typeof Entity.Type;

/**
 * The entities that changed this tick, whole, and the ones gone. `time` is the client's clock in
 * milliseconds, as in `View`, so the browser moves them smoothly between ticks.
 */
export const Entities = Schema.TaggedStruct("Entities", { time: Schema.Finite, entities: Schema.Array(Entity), removed: Schema.Array(Schema.String) });
export type Entities = typeof Entities.Type;

/**
 * Rain and snow around the camera (`WeatherRenderState`), when it changes: how strong (0 when none,
 * then nothing else is said), the Weather Radius option, and with a change of columns the columns,
 * 14 bytes each, little-endian, rain before snow as the client lists them: x and z (i32), bottom and
 * top (i16), the light where the column is sampled (u8: block light in the low four bits, sky light
 * in the high), and 0 for rain or 1 for snow (u8). How a column moves comes from the game time and
 * the client's random seed of its position, as `WeatherEffectRenderer` works it out.
 */
export const Weather = Schema.TaggedStruct("Weather", {
  intensity: Schema.Finite,
  radius: Schema.Finite,
  columns: Schema.optionalKey(Schema.Uint8ArrayFromBase64),
});
export type Weather = typeof Weather.Type;

/**
 * The particles the client draws this tick, at its start and at its end (`QuadParticleRenderState`),
 * so a browser moves them in between; an empty list once they are gone. `eye` is where the camera
 * was, which the positions are relative to; `sprites` names the sprites first used here (`<atlas>
 * <sprite>`, `minecraft:textures/atlas/particles.png minecraft:splash_0`), numbered on from those
 * before, like `States`. Each particle is 56 bytes, little-endian: its position at the start and at
 * the end of the tick (f32 x 3 each); its turn from facing the camera, a quaternion x, y, z, w (i16
 * each, of 32767); its size at the start and at the end (f32 each); u0, u1, v0, v1 within its
 * sprite (u16 each, of 65535); its sprite's number, with 0x8000 when it is blended (u16); its
 * light, block then sky (u8 each, of 240 as `LightCoordsUtil` packs them); its color (u32,
 * 0xAARRGGBB).
 */
export const Particles = Schema.TaggedStruct("Particles", {
  time: Schema.Finite,
  eye: Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]),
  sprites: Schema.optionalKey(Schema.Array(Schema.String)),
  particles: Schema.Uint8ArrayFromBase64,
});
export type Particles = typeof Particles.Type;

export const Frame = Schema.Union([Hello, States, Section, Unload, View, Look, Tick, Models, Entities, Animations, Animate, Weather, Particles]);
export type Frame = typeof Frame.Type;

/** One frame as a line of the stream. */
export const FrameJson = Schema.fromJsonString(Frame);
