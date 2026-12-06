import { Array, Option, Record, Schema, String } from "effect";
import { dual } from "effect/Function";

/**
 * Block models as the client bakes them, read from the model JSON in the client JAR. The rules
 * follow the 26.3 client (`FaceBakery`, `UnbakedCuboidGeometry`, `BlockModelRotation`, `BlockMath`,
 * `CuboidRotation`), so an update means comparing these few classes, not maintaining block lists:
 * which blocks exist, how they look and how they rotate all come from the JAR.
 */

const DirectionJson = Schema.Literals(["down", "up", "north", "south", "west", "east"]);
export type Direction = typeof DirectionJson.Type;
export const directions: ReadonlyArray<Direction> = ["down", "up", "north", "south", "west", "east"];

export type Vec3 = readonly [number, number, number];
/** Row-major 3x3. */
type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

/** A vector of `g` per axis. */
const vec3 = (g: (axis: 0 | 1 | 2) => number): Vec3 => [g(0), g(1), g(2)];
/** A matrix of `g` per row-major index. */
const mat3 = (g: (index: number) => number): Mat3 => [g(0), g(1), g(2), g(3), g(4), g(5), g(6), g(7), g(8)];

const normals: Record<Direction, Vec3> = {
  down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0],
};
const directionNames: ReadonlySet<string> = new Set(directions);
const isDirection = (name: string): name is Direction => directionNames.has(name);

// The JSON as written in assets/minecraft/models.

const Vec3Json = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);

export const TextureValue = Schema.Union([Schema.String, Schema.Struct({ sprite: Schema.String, force_translucent: Schema.optionalKey(Schema.Boolean) })]);
export type TextureValue = typeof TextureValue.Type;

export const FaceJson = Schema.Struct({
  texture: Schema.String,
  uv: Schema.optionalKey(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite])),
  rotation: Schema.optionalKey(Schema.Finite),
  cullface: Schema.optionalKey(Schema.String),
  tintindex: Schema.optionalKey(Schema.Finite),
});
export type FaceJson = typeof FaceJson.Type;

export const ElementJson = Schema.Struct({
  from: Vec3Json,
  to: Vec3Json,
  rotation: Schema.optionalKey(Schema.Struct({
    origin: Vec3Json,
    axis: Schema.optionalKey(Schema.Literals(["x", "y", "z"])),
    angle: Schema.optionalKey(Schema.Finite),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
    z: Schema.optionalKey(Schema.Finite),
    rescale: Schema.optionalKey(Schema.Boolean),
  })),
  faces: Schema.Struct({
    down: Schema.optionalKey(FaceJson),
    up: Schema.optionalKey(FaceJson),
    north: Schema.optionalKey(FaceJson),
    south: Schema.optionalKey(FaceJson),
    west: Schema.optionalKey(FaceJson),
    east: Schema.optionalKey(FaceJson),
  }),
  shade_direction_override: Schema.optionalKey(DirectionJson),
  light_emission: Schema.optionalKey(Schema.Finite),
});
export type ElementJson = typeof ElementJson.Type;

/** A file of assets/minecraft/models. */
export const ModelJson = Schema.Struct({
  parent: Schema.optionalKey(Schema.String),
  textures: Schema.optionalKey(Schema.Record(Schema.String, TextureValue)),
  elements: Schema.optionalKey(Schema.Array(ElementJson)),
  ambientocclusion: Schema.optionalKey(Schema.Boolean),
});
export type ModelJson = typeof ModelJson.Type;

/** A texture a face resolved to: the sprite's id (`block/stone`) and whether it is always drawn translucent. */
export interface Material {
  readonly sprite: string;
  readonly forceTranslucent: boolean;
}

/** One baked face, in block coordinates (0 to 1). */
export interface Quad {
  /** Four corners, x y z each. */
  readonly positions: Float32Array;
  /** Four corners, u v each, within the sprite (0 to 1). */
  readonly uvs: Float32Array;
  /** The part of the sprite the face shows (min u, min v, max u, max v), for its transparency. */
  readonly uvRect: readonly [number, number, number, number];
  readonly material: Material;
  /** Which way the face points after all rotations. */
  readonly direction: Direction;
  /** Dropped when the neighbour on this side hides it. */
  readonly cullface: Direction | undefined;
  /** -1 for none; otherwise the block's tint for this index applies. */
  readonly tintIndex: number;
  /** The direction whose brightness the face takes. */
  readonly shade: Direction;
  readonly lightEmission: number;
}

export interface BakedModel {
  readonly quads: ReadonlyArray<Quad>;
  readonly ambientOcclusion: boolean;
}

/** A model reference as found in JSON (`minecraft:block/stone`, `block/stone`) as a lookup id (`block/stone`). */
export const modelId = (reference: string) => String.replace(reference, /^minecraft:/, "");

export class ModelError extends Schema.TaggedError<ModelError, { readonly brand: unique symbol }>()("ModelError", { message: Schema.String }) {}

/** Parent chain resolved: the nearest elements and ambient occlusion, textures merged child over parent. */
export interface ResolvedModel {
  readonly elements: ReadonlyArray<ElementJson>;
  readonly textures: Readonly<Record<string, TextureValue>>;
  readonly ambientOcclusion: boolean;
}

export const resolve: {
  (id: string): (models: ReadonlyMap<string, ModelJson>) => ResolvedModel;
  (models: ReadonlyMap<string, ModelJson>, id: string): ResolvedModel;
} = dual(2, (models: ReadonlyMap<string, ModelJson>, id: string): ResolvedModel => {
  let elements: ReadonlyArray<ElementJson> | undefined;
  let ambientOcclusion: boolean | undefined;
  const textures: Record<string, TextureValue> = {};
  const seen = new Set<string>();
  for (let current: string | undefined = modelId(id); current !== undefined;) {
    if (seen.has(current)) throw ModelError.make({ message: `model ${id} has a parent cycle at ${current}` });
    seen.add(current);
    const model = models.get(current);
    if (model === undefined) throw ModelError.make({ message: `model ${current} (for ${id}) is missing` });
    elements ??= model.elements;
    ambientOcclusion ??= model.ambientocclusion;
    for (const [slot, value] of Record.toEntries(model.textures ?? {})) if (!(slot in textures)) textures[slot] = value;
    current = model.parent === undefined ? undefined : modelId(model.parent);
  }
  return { elements: elements ?? [], textures, ambientOcclusion: ambientOcclusion ?? true };
});

/** The sprite behind `#slot`, following references; undefined when the slot leads nowhere (vanilla draws the missing texture). */
const material = (textures: Readonly<Record<string, TextureValue>>, reference: string): Material | undefined => {
  let slot = String.replace(reference, /^#/, "");
  for (let depth = 0; depth < 32; depth++) {
    const value = textures[slot];
    if (value === undefined) return undefined;
    const sprite = typeof value === "string" ? value : value.sprite;
    if (!String.startsWith(sprite, "#")) return { sprite: modelId(sprite), forceTranslucent: typeof value !== "string" && value.force_translucent === true };
    slot = String.slice(sprite, 1);
  }
  return undefined;
};

// Rotations. Block rotations are the 24 cube symmetries; Variant x, y, z compose as z ∘ y ∘ x.

const multiply = (a: Mat3, b: Mat3): Mat3 => [
  a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
  a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
  a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
];
const transpose = (m: Mat3): Mat3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const apply = (m: Mat3, v: Vec3): Vec3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];
const identity: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const isIdentity = (m: Mat3) => Array.every(m, (value, index) => value === identity[index]);
const power = (m: Mat3, times: number) => {
  let result = identity;
  for (let at = 0; at < times; at++) result = multiply(m, result);
  return result;
};

/** A quarter turn of a variant (`BLOCK_ROT_X_90` and friends): x 90 takes up to north, y 90 takes north to east. */
const quarter = { x: [1, 0, 0, 0, 0, 1, 0, -1, 0], y: [0, 0, -1, 0, 1, 0, 1, 0, 0], z: [0, 1, 0, -1, 0, 0, 0, 0, 1] } satisfies Record<string, Mat3>;

/** The rotation of a blockstate variant; `x`, `y`, `z` in quarter turns. */
export const variantRotation: {
  (y: number, z: number): (x: number) => Mat3;
  (x: number, y: number, z: number): Mat3;
} = dual(3, (x: number, y: number, z: number): Mat3 =>
  multiply(power(quarter.z, z), multiply(power(quarter.y, y), power(quarter.x, x))));

/** Right-handed rotation by `angle` degrees around a unit axis. */
const rotation = (axis: Vec3, degrees: number): Mat3 => {
  const radians = (degrees * Math.PI) / 180;
  const c = Math.cos(radians), s = Math.sin(radians), t = 1 - c;
  const [x, y, z] = axis;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
};
/** Exact for quarter turns, so faces stay on the grid. */
const snap = (m: Mat3): Mat3 => mat3((index) => Math.round(m[index]));

const nearest = (v: Vec3): Direction => {
  let best: Direction = "north";
  let bestDot = -Infinity;
  for (const direction of directions) {
    const n = normals[direction];
    const dot = n[0] * v[0] + n[1] * v[1] + n[2] * v[2];
    if (dot > bestDot) {
      bestDot = dot;
      best = direction;
    }
  }
  return best;
};

/** How a face's own 2D frame (u right, v down, normal out) sits in the block, per side (`BlockMath`). */
const localToGlobal: Record<Direction, Mat3> = {
  south: identity,
  east: snap(rotation([0, 1, 0], 90)),
  west: snap(rotation([0, 1, 0], -90)),
  north: snap(rotation([0, 1, 0], 180)),
  up: snap(rotation([1, 0, 0], -90)),
  down: snap(rotation([1, 0, 0], 90)),
};

/** The UV transform uvlock applies to a face that was `side` before `turn` (`BlockMath.getFaceTransformation`, inverted). */
const uvLockTransform = (turn: Mat3, side: Direction): Mat3 => {
  const action = multiply(turn, localToGlobal[side]);
  const newSide = nearest(apply(action, [0, 0, 1]));
  return transpose(multiply(transpose(localToGlobal[newSide]), action));
};

// The client computes positions and facing in 32-bit floats through JOML. Faces of elements turned
// by 22.5 or 45 degrees lie exactly between two directions, and only the same float steps break that
// tie the same way, which decides their brightness. So these steps follow JOML operation by operation
// (`Matrix4f.rotationX/Y/Z/ZYX`, `Math.cosFromSin`, `Vector3f.mulPosition`, `GeometryUtils.normal`),
// with `fma` unfused as JOML has it by default.
const f = Math.fround;
const PI = f(Math.PI);
const TWO_PI = f(PI * 2);
const fma = (a: number, b: number, c: number) => f(f(a * b) + c);
const radians = (degrees: number) => f(f(degrees) * f(PI / 180));
const sinCos = (angle: number): readonly [number, number] => {
  const sin = f(Math.sin(angle));
  const cos = f(Math.sqrt(f(1 - f(sin * sin))));
  const a = f(angle + f(1.5707964));
  let b = f(a - f(Math.trunc(f(a / TWO_PI)) * TWO_PI));
  if (b < 0) b = f(TWO_PI + b);
  return [sin, b >= PI ? -cos : cos];
};

/** The element's own rotation (`CuboidRotation`), with its rescale, as float rows. */
const elementTransform = (rotationJson: NonNullable<ElementJson["rotation"]>): Mat3 => {
  let m: Mat3;
  if (rotationJson.axis !== undefined || rotationJson.angle !== undefined) {
    const angle = rotationJson.angle ?? 0;
    if (angle === 0) return identity;
    const [sin, cos] = sinCos(radians(angle));
    m = rotationJson.axis === "x" ? [1, 0, 0, 0, cos, -sin, 0, sin, cos]
      : rotationJson.axis === "y" ? [cos, 0, sin, 0, 1, 0, -sin, 0, cos]
      : [cos, -sin, 0, sin, cos, 0, 0, 0, 1];
  } else {
    const [sinX, cosX] = sinCos(radians(rotationJson.x ?? 0));
    const [sinY, cosY] = sinCos(radians(rotationJson.y ?? 0));
    const [sinZ, cosZ] = sinCos(radians(rotationJson.z ?? 0));
    const nm20 = f(cosZ * sinY), nm21 = f(sinZ * sinY);
    m = [
      f(cosZ * cosY), f(f(-sinZ * cosX) + f(nm20 * sinX)), f(f(-sinZ * -sinX) + f(nm20 * cosX)),
      f(sinZ * cosY), f(f(cosZ * cosX) + f(nm21 * sinX)), f(f(cosZ * -sinX) + f(nm21 * cosX)),
      -sinY, f(cosY * sinX), f(cosY * cosX),
    ];
  }
  if (rotationJson.rescale === true && !isIdentity(m)) {
    const scale = Array.map([0, 1, 2], (axis) => {
      const turned = Array.map([0, 1, 2], (row) => Math.abs(fma(m[row * 3], axis === 0 ? 1 : 0, fma(m[row * 3 + 1], axis === 1 ? 1 : 0, f(m[row * 3 + 2] * (axis === 2 ? 1 : 0))))));
      return f(1 / Math.max(...turned));
    });
    const unscaled = m;
    m = mat3((index) => f(unscaled[index] * scale[index % 3]));
  }
  return m;
};

/** `vertex - origin`, turned by `m`, `+ origin`, in floats (`FaceBakery.rotateVertexBy`). */
const turnAround = (m: Mat3, p: Vec3, origin: Vec3): Vec3 => {
  const x = f(p[0] - origin[0]), y = f(p[1] - origin[1]), z = f(p[2] - origin[2]);
  const row = (r: number) => fma(m[r * 3], x, fma(m[r * 3 + 1], y, fma(m[r * 3 + 2], z, 0)));
  return [f(row(0) + origin[0]), f(row(1) + origin[1]), f(row(2) + origin[2])];
};

/** The direction a quad faces (`FaceBakery.calculateFacing`): undefined when it has no area. */
const facing = (a: Vec3, b: Vec3, c: Vec3): Direction | undefined => {
  let x = f(f(f(b[1] - a[1]) * f(c[2] - a[2])) - f(f(b[2] - a[2]) * f(c[1] - a[1])));
  let y = f(f(f(b[2] - a[2]) * f(c[0] - a[0])) - f(f(b[0] - a[0]) * f(c[2] - a[2])));
  let z = f(f(f(b[0] - a[0]) * f(c[1] - a[1])) - f(f(b[1] - a[1]) * f(c[0] - a[0])));
  const scalar = f(1 / f(Math.sqrt(f(f(x * x) + f(f(y * y) + f(z * z))))));
  x = f(x * scalar);
  y = f(y * scalar);
  z = f(z * scalar);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  let best: Direction | undefined;
  let closest = 0;
  for (const direction of directions) {
    const n = normals[direction];
    const product = fma(x, n[0], fma(y, n[1], f(z * n[2])));
    if (product >= 0 && product > closest) {
      closest = product;
      best = direction;
    }
  }
  return best;
};

// Corners of each face, in the client's order (`FaceInfo`): [x from max?, y from max?, z from max?].
const corners: Record<Direction, ReadonlyArray<readonly [boolean, boolean, boolean]>> = {
  down: [[false, false, true], [false, false, false], [true, false, false], [true, false, true]],
  up: [[false, true, false], [false, true, true], [true, true, true], [true, true, false]],
  north: [[true, true, false], [true, false, false], [false, false, false], [false, true, false]],
  south: [[false, true, true], [false, false, true], [true, false, true], [true, true, true]],
  west: [[false, true, false], [false, false, false], [false, false, true], [false, true, true]],
  east: [[true, true, true], [true, false, true], [true, false, false], [true, true, false]],
};

/** The UVs a face without `uv` gets, from the element's box (`FaceBakery.defaultFaceUV`), in pixels. */
const defaultUv = (from: Vec3, to: Vec3, side: Direction): readonly [number, number, number, number] => {
  switch (side) {
    case "down": return [from[0], 16 - to[2], to[0], 16 - from[2]];
    case "up": return [from[0], from[2], to[0], to[2]];
    case "north": return [16 - to[0], 16 - to[1], 16 - from[0], 16 - from[1]];
    case "south": return [from[0], 16 - to[1], to[0], 16 - from[1]];
    case "west": return [from[2], 16 - to[1], to[2], 16 - from[1]];
    case "east": return [16 - to[2], 16 - to[1], 16 - from[2], 16 - from[1]];
  }
};

/** Puts the corners of an axis-aligned quad back into the client's order for its final direction (`recalculateWinding`). */
const rewind = (positions: Array<Vec3>, uvs: Array<readonly [number, number]>, direction: Direction) => {
  const min = Array.map([0, 1, 2], (axis) => Math.min(...Array.map(positions, (p) => p[axis])));
  const max = Array.map([0, 1, 2], (axis) => Math.max(...Array.map(positions, (p) => p[axis])));
  Array.forEach(corners[direction], (corner, vertex) => {
    const target = Array.map(corner, (useMax, axis) => (useMax ? max[axis] : min[axis]));
    const match = Array.findFirstIndex(positions, (p, index) => index >= vertex && Array.every(p, (value, axis) => value === target[axis]));
    if (Option.isNone(match)) throw ModelError.make({ message: "cannot rewind a quad" });
    const found = match.value;
    [positions[vertex], positions[found]] = [positions[found], positions[vertex]];
    [uvs[vertex], uvs[found]] = [uvs[found], uvs[vertex]];
  });
};

const quadrantShift = (degrees: number | undefined) => (((((degrees ?? 0) % 360) + 360) % 360) / 90) | 0;

export interface VariantTransform {
  /** Quarter turns. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly uvlock: boolean;
}

export const noTransform: VariantTransform = { x: 0, y: 0, z: 0, uvlock: false };

/** Bakes a resolved model under a variant's rotation into quads, as `UnbakedCuboidGeometry.bake` does. */
export const bake: {
  (transform?: VariantTransform): (model: ResolvedModel) => BakedModel;
  (model: ResolvedModel, transform?: VariantTransform): BakedModel;
} = dual((args) => typeof args[0] === "object" && args[0] !== null && "elements" in args[0], (model: ResolvedModel, transform: VariantTransform = noTransform): BakedModel => {
  const turn = variantRotation(transform.x, transform.y, transform.z);
  const turned = !isIdentity(turn);
  const quads: Array<Quad> = [];
  for (const element of model.elements) {
    const { from, to } = element;
    // Flat elements only keep the faces that lie in their plane.
    const drawX = from[1] !== to[1] && from[2] !== to[2];
    const drawY = from[0] !== to[0] && from[2] !== to[2];
    const drawZ = from[0] !== to[0] && from[1] !== to[1];
    const elementRotation = element.rotation;
    const rotated = elementRotation === undefined
      ? undefined
      : { origin: vec3((axis) => f(f(elementRotation.origin[axis]) * 0.0625)), matrix: elementTransform(elementRotation) };
    for (const side of directions) {
      const face = element.faces[side];
      if (face === undefined) continue;
      if (side === "west" || side === "east" ? !drawX : side === "down" || side === "up" ? !drawY : !drawZ) continue;
      const uv = face.uv ?? defaultUv(from, to, side);
      const shift = quadrantShift(face.rotation);
      const uvTransform = turned && transform.uvlock ? uvLockTransform(turn, side) : identity;
      const positions: Array<Vec3> = [];
      const uvs: Array<readonly [number, number]> = [];
      Array.forEach(corners[side], (corner, vertex) => {
        let p = vec3((axis) => f(f(corner[axis] ? to[axis] : from[axis]) / 16));
        if (rotated !== undefined) p = turnAround(rotated.matrix, p, rotated.origin);
        if (turned) p = turnAround(turn, p, [0.5, 0.5, 0.5]);
        positions.push(p);
        const index = (vertex + shift) % 4;
        let u = (index === 0 || index === 1 ? uv[0] : uv[2]) / 16;
        let v = (index === 0 || index === 3 ? uv[1] : uv[3]) / 16;
        if (uvTransform !== identity) {
          const moved = apply(uvTransform, [u - 0.5, v - 0.5, 0]);
          u = moved[0] + 0.5;
          v = moved[1] + 0.5;
        }
        uvs.push([u, v]);
      });
      // A quad without area faces up, like in the client.
      const direction = facing(positions[0], positions[1], positions[2]) ?? "up";
      if (rotated === undefined) rewind(positions, uvs, direction);
      const resolved = material(model.textures, face.texture);
      const cullface = face.cullface === undefined || !isDirection(face.cullface) ? undefined : nearest(apply(turn, normals[face.cullface]));
      quads.push({
        positions: new Float32Array(positions.flat()),
        uvs: new Float32Array(uvs.flat()),
        uvRect: [Math.min(uv[0], uv[2]) / 16, Math.min(uv[1], uv[3]) / 16, Math.max(uv[0], uv[2]) / 16, Math.max(uv[1], uv[3]) / 16],
        material: resolved ?? { sprite: "missingno", forceTranslucent: false },
        direction,
        cullface,
        tintIndex: face.tintindex ?? -1,
        shade: element.shade_direction_override ?? direction,
        lightEmission: element.light_emission ?? 0,
      });
    }
  }
  return { quads, ambientOcclusion: model.ambientOcclusion };
});
