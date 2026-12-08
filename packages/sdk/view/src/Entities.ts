import { Array, Effect, FiberSet, Option, Result, type Scope, String } from "effect";
import type * as Animation from "./Animation.ts";
import * as Assets from "./Assets.ts";
import * as Clock from "./Clock.ts";
import type * as Png from "./Png.ts";
import type * as Sprite from "./Sprite.ts";
import type * as World from "./World.ts";

/**
 * The entities and block entities a client sees, from its world stream: the models their renderers
 * submitted (`World.Models`, `World.Entities`), posed between ticks on the client's `Clock` and
 * turned into vertices the way `ModelPart.render` compiles them: each part translated, rotated
 * (`rotationZYX`) and scaled in its parent's pose, every face's corners through the part's matrix
 * and its normal through the normal matrix, as the client's `PoseStack` keeps them.
 */

/**
 * A vertex is 36 bytes, the client's `ENTITY` format in the order the shader reads it: position
 * relative to the eye (3 x f32), texture UV (2 x f32), color (4 x u8, the tint), overlay color
 * (4 x u8), light (2 x u16: block and sky, 0 to 240), normal (4 x i8, as the client packs it).
 */
export const stride = 44;

/** Faces of one render type and texture, to draw together. */
export interface Batch {
  readonly renderType: World.RenderType;
  /** The texture, by the name the client gave it, and its pixels. */
  readonly texture: string;
  readonly image: Png.Image;
  /** The second texture: the enchantment glint when the render type has one (`GlintSampler`), or its `Sampler1`. */
  readonly glint?: Png.Image;
  readonly vertices: Uint8Array<ArrayBuffer>;
  readonly quads: number;
  /** Squared distance of its nearest submit from the eye, to draw blended batches far to near. */
  readonly distance: number;
}

export interface Entities {
  /** Takes a frame of the stream, which arrived at browser time `arrived`. */
  readonly apply: (frame: World.Frame, arrived?: number) => void;
  /** The faces to draw at browser time `now`, relative to `eye`. */
  readonly batches: (eye: readonly [number, number, number], now?: number) => ReadonlyArray<Batch>;
  /** Entities known, and textures still being read. */
  readonly stats: () => { readonly entities: number; readonly loading: number };
}

interface Sample {
  readonly time: number;
  /** Undefined once the entity is gone. */
  readonly entity: World.Entity | undefined;
}

/** A model ready for posing: its parts' faces as floats. */
interface Model {
  readonly parts: ReadonlyArray<{ readonly parent: number; readonly pose: ReadonlyArray<number>; readonly faces: Float32Array }>;
}

/** Bytes of a face: normal, then four corners of position and UV, as float32. */
const faceBytes = 23 * 4;

/** An item's or block model's quads, by render type and sprite. */
interface Mesh {
  readonly groups: ReadonlyArray<{ readonly renderType: number; readonly sprite: string; readonly tintIndex: number; readonly emission: number; readonly color?: number; readonly atlas?: readonly [number, number, number, number]; readonly faces: Float32Array }>;
}

/** `mesh` ready to draw, or undefined when its quads name a render type this stream did not define. */
const prepareMesh = (mesh: World.Mesh, renderTypes: ReadonlyArray<World.RenderType>): Mesh | undefined =>
  Array.every(mesh.groups, (group) => renderTypes[group.renderType] !== undefined && group.faces.byteLength % faceBytes === 0)
    ? { groups: Array.map(mesh.groups, (group) => ({ ...group, faces: new Float32Array(group.faces.slice().buffer) })) }
    : undefined;

/** `ARGB.multiply`. */
const multiply = (a: number, b: number) => {
  if (a === -1 || a >>> 0 === 0xffffffff) return b;
  if (b === -1 || b >>> 0 === 0xffffffff) return a;
  const channel = (shift: number) => Math.floor((((a >>> shift) & 0xff) * ((b >>> shift) & 0xff)) / 255) << shift;
  return (channel(24) | channel(16) | channel(8) | channel(0)) >>> 0;
};

/** `LightCoordsUtil.lightCoordsWithEmission`: block and sky light at least `emission`. */
const withEmission = (light: number, emission: number) => {
  if (emission === 0) return light;
  const block = Math.max((light >>> 4) & 0xf, emission), sky = Math.max((light >>> 20) & 0xf, emission);
  return (block << 4) | (sky << 20);
};

/** `model` ready for posing, or undefined when it does not hold together: parents come before their children. */
const prepare = (model: World.Model): Model | undefined =>
  Array.every(model.parts, (part, index) => part.parent >= -1 && part.parent < index && part.pose.length === 9 && part.faces.byteLength % faceBytes === 0)
    ? { parts: Array.map(model.parts, (part) => ({ parent: part.parent, pose: part.pose, faces: new Float32Array(part.faces.slice().buffer) })) }
    : undefined;

/** Whether `submit` names a model and render type this stream defined, and only parts its model has. */
const known = (models: ReadonlyArray<Model | undefined>, renderTypes: ReadonlyArray<World.RenderType>, submit: World.Submit) => {
  const model = models[submit.model];
  if (model === undefined || renderTypes[submit.renderType] === undefined) return false;
  const part = (index: number | undefined) => index !== undefined && Number.isInteger(index) && index >= 0 && index < model.parts.length;
  return submit.pose.length === 16 && submit.normal.length === 9 && Array.every(submit.poses, (pose) => pose.length === 10 && part(pose[0])) && Array.every(submit.hidden, part) && Array.every(submit.skipped, part);
};
const knownMesh = (meshes: ReadonlyArray<Mesh | undefined>, submit: World.MeshSubmit) =>
  meshes[submit.mesh] !== undefined && submit.pose.length === 16 && submit.normal.length === 9;

const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

/** Column-major 4x4 times 4x4. */
const multiply4 = (a: ArrayLike<number>, b: ArrayLike<number>, out: Float64Array) => {
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
};
const multiply3 = (a: ArrayLike<number>, b: ArrayLike<number>, out: Float64Array) => {
  for (let column = 0; column < 3; column++) {
    for (let row = 0; row < 3; row++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += a[k * 3 + row] * b[column * 3 + k];
      out[column * 3 + row] = sum;
    }
  }
  return out;
};

/**
 * `ModelPart.translateAndRotate` of a pose (x, y, z, xRot, yRot, zRot, xScale, yScale, zScale): the
 * part's matrix and normal matrix, `PoseStack.translate`, `rotate(rotationZYX)` and `scale`.
 */
const partTransform = (pose: ArrayLike<number>) => {
  const x = pose[0], y = pose[1], z = pose[2], xRot = pose[3], yRot = pose[4], zRot = pose[5], sx = pose[6], sy = pose[7], sz = pose[8];
  const cx = Math.cos(xRot), snx = Math.sin(xRot), cy = Math.cos(yRot), sny = Math.sin(yRot), cz = Math.cos(zRot), snz = Math.sin(zRot);
  // Rz * Ry * Rx, column-major.
  const r = [
    cz * cy, snz * cy, -sny,
    cz * sny * snx - snz * cx, snz * sny * snx + cz * cx, cy * snx,
    cz * sny * cx + snz * snx, snz * sny * cx - cz * snx, cy * cx,
  ];
  const matrix = new Float64Array([
    r[0] * sx, r[1] * sx, r[2] * sx, 0,
    r[3] * sy, r[4] * sy, r[5] * sy, 0,
    r[6] * sz, r[7] * sz, r[8] * sz, 0,
    x / 16, y / 16, z / 16, 1,
  ]);
  // `PoseStack.Pose.scale`: the same size on every axis keeps only the signs, otherwise the inverse.
  const uniform = Math.abs(sx) === Math.abs(sy) && Math.abs(sy) === Math.abs(sz);
  const [nx, ny, nz] = uniform ? [Math.sign(sx), Math.sign(sy), Math.sign(sz)] : [1 / sx, 1 / sy, 1 / sz];
  const normal = new Float64Array([r[0] * nx, r[1] * nx, r[2] * nx, r[3] * ny, r[4] * ny, r[5] * ny, r[6] * nz, r[7] * nz, r[8] * nz]);
  return { matrix, normal };
};

/** A matrix between two, its columns kept at their lengths so a turn does not shrink what turns. */
const between = (from: ReadonlyArray<number>, to: ReadonlyArray<number>, t: number, size: 3 | 4) => {
  const out = Array.map(from, (value, index) => lerp(value, to[index], t));
  for (let column = 0; column < 3; column++) {
    const length = (array: ReadonlyArray<number>) => Math.hypot(array[column * size], array[column * size + 1], array[column * size + 2]);
    const wanted = lerp(length(from), length(to), t), now = length(out);
    if (now === 0) continue;
    for (let row = 0; row < 3; row++) out[column * size + row] *= wanted / now;
  }
  return out;
};

/** Every part's pose in a submit: the initial ones with the client's changes. */
const poses = (model: Model, submit: World.Submit) => {
  const out = Array.map(model.parts, (part) => part.pose);
  for (const [index, ...pose] of submit.poses) out[index] = pose;
  return out;
};

/** `entity` between two samples of it, `t` of the way, when its submits are the same models. */
const interpolate = (models: ReadonlyArray<Model | undefined>, from: World.Entity, to: World.Entity, t: number): World.Entity => {
  if (t >= 1) return to;
  const fromMeshes = from.meshes ?? [], toMeshes = to.meshes ?? [];
  const same = from.submits.length === to.submits.length && Array.every(from.submits, (submit, index) => submit.model === to.submits[index].model)
    && fromMeshes.length === toMeshes.length && Array.every(fromMeshes, (submit, index) => submit.mesh === toMeshes[index].mesh);
  if (!same) return t < 0.5 ? from : to;
  return {
    id: to.id,
    // Written anew each tick, relative to the entity: it moves with it, as it was at the later tick.
    ...(to.geometry === undefined ? {} : { geometry: to.geometry }),
    meshes: Array.map(toMeshes, (submit, index) => ({
      ...submit,
      pose: between(fromMeshes[index].pose, submit.pose, t, 4),
      normal: between(fromMeshes[index].normal, submit.normal, t, 3),
    })),
    position: [lerp(from.position[0], to.position[0], t), lerp(from.position[1], to.position[1], t), lerp(from.position[2], to.position[2], t)],
    submits: Array.map(to.submits, (submit, index) => {
      const before = from.submits[index];
      const model = models[submit.model];
      // Never: the stream's submits are of known models.
      if (model === undefined) return submit;
      const a = poses(model, before), b = poses(model, submit);
      return {
        ...submit,
        pose: between(before.pose, submit.pose, t, 4),
        normal: between(before.normal, submit.normal, t, 3),
        poses: Array.map(b, (pose, part) => [part, ...Array.map(pose, (value, at) => lerp(a[part][at], value, t))]),
      };
    }),
  };
};

/**
 * What the render type does with the submit's texture matrix, as `entity.vsh` and `item.vsh` do:
 * moves the texture coordinates (`APPLY_TEXTURE_MATRIX`), or gives the glint its own (`GLINT`).
 */
const textured = (renderType: World.RenderType, matrix: ReadonlyArray<number> | undefined) => {
  const apply = (u: number, v: number): readonly [number, number] => matrix === undefined ? [u, v] : [matrix[0] * u + matrix[4] * v + matrix[12], matrix[1] * u + matrix[5] * v + matrix[13]];
  return {
    uv: renderType.flags.includes("APPLY_TEXTURE_MATRIX") ? apply : (u: number, v: number) => [u, v] as const,
    glint: renderType.flags.includes("GLINT") ? apply : () => [0, 0] as const,
  };
};

/** Writes the vertices of `submit` of an entity at `position` (relative to the eye) into `out`. */
const compile = (model: Model, renderType: World.RenderType, submit: World.Submit, offset: readonly [number, number, number], out: Writer) => {
  const texturing = textured(renderType, submit.textureMatrix);
  const pose = poses(model, submit);
  const hidden = new Set(submit.hidden), skipped = new Set(submit.skipped);
  const matrices: Array<Float64Array | undefined> = [];
  const normals: Array<Float64Array | undefined> = [];
  const color = submit.tint >>> 0, overlay = submit.overlay >>> 0;
  Array.forEach(model.parts, (part, index) => {
    const parentMatrix = part.parent === -1 ? submit.pose : matrices[part.parent];
    const parentNormal = part.parent === -1 ? submit.normal : normals[part.parent];
    // A hidden part hides its children too.
    if (parentMatrix === undefined || parentNormal === undefined || hidden.has(index)) return;
    const local = partTransform(pose[index]);
    const matrix = multiply4(parentMatrix, local.matrix, new Float64Array(16));
    const normal = multiply3(parentNormal, local.normal, new Float64Array(9));
    matrices[index] = matrix;
    normals[index] = normal;
    if (skipped.has(index)) return;
    const faces = part.faces;
    for (let at = 0; at < faces.length; at += 23) {
      const fx = faces[at], fy = faces[at + 1], fz = faces[at + 2];
      let nx = normal[0] * fx + normal[3] * fy + normal[6] * fz;
      let ny = normal[1] * fx + normal[4] * fy + normal[7] * fz;
      let nz = normal[2] * fx + normal[5] * fy + normal[8] * fz;
      const length = Math.hypot(nx, ny, nz) || 1;
      nx /= length;
      ny /= length;
      nz /= length;
      for (let corner = 0; corner < 4; corner++) {
        const v = at + 3 + corner * 5;
        const x = faces[v] / 16, y = faces[v + 1] / 16, z = faces[v + 2] / 16;
        const [u, uv] = texturing.uv(faces[v + 3], faces[v + 4]), [gu, gv] = texturing.glint(faces[v + 3], faces[v + 4]);
        out.vertex(
          matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12] + offset[0],
          matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13] + offset[1],
          matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14] + offset[2],
          u, uv, color, overlay, submit.light, nx, ny, nz, gu, gv,
        );
      }
    }
  });
};

/** The directions a model's face can have, in `Direction` order, and the turn of each (`Direction.getRotation`) as a function. */
const decalTurns: ReadonlyArray<readonly [readonly [number, number, number], (x: number, y: number, z: number) => readonly [number, number, number]]> = [
  [[0, -1, 0], (x, y, z) => [x, -y, -z]],
  [[0, 1, 0], (x, y, z) => [x, y, z]],
  // `rotationXYZ(PI / 2, 0, c)`: about z by c, then about x by a quarter turn.
  [[0, 0, -1], (x, y, z) => [-x, -z, -y]],
  [[0, 0, 1], (x, y, z) => [x, -z, y]],
  [[-1, 0, 0], (x, y, z) => [-y, -z, x]],
  [[1, 0, 0], (x, y, z) => [y, -z, -x]],
];

/**
 * `SheetedDecalTextureGenerator.setSheetedDecalUv` for an item in the world, where the decal pose
 * is the item's: the glint by the corner's place in the model, seen from the face's direction.
 */
const decalUv = (x: number, y: number, z: number, nx: number, ny: number, nz: number): readonly [number, number] => {
  // `Direction.getApproximateNearest`: the first of the largest.
  let best = decalTurns[0], most = Number.NEGATIVE_INFINITY;
  for (const turn of decalTurns) {
    const dot = turn[0][0] * nx + turn[0][1] * ny + turn[0][2] * nz;
    if (dot > most) [best, most] = [turn, dot];
  }
  // `rotateY(PI)`, then `rotateX(-PI / 2)`.
  const [tx, ty] = best[1](-x, -z, -y);
  const scale = 0.0078125;
  return [-tx * scale, -ty * scale];
};

/** Writes the quads of a mesh submit's `group` of an entity at `offset` (relative to the eye) into `out`, as `putBakedQuad` does. */
const compileQuads = (group: Mesh["groups"][number], renderType: World.RenderType, submit: World.MeshSubmit, offset: readonly [number, number, number], out: Writer) => {
  const matrix = submit.pose, normal = submit.normal;
  const texturing = textured(renderType, submit.textureMatrix);
  // The glint goes by where the sprite is in the client's atlas, or by where the corner is (`GLINT_SPECIAL`).
  const [u0, v0, u1, v1] = group.atlas ?? [0, 0, 1, 1];
  const special = renderType.flags.includes("GLINT_SPECIAL");
  const index = group.tintIndex;
  const tinted = index >= 0 && index < submit.tints.length ? multiply(submit.tint, submit.tints[index]) : submit.tint;
  const color = (group.color === undefined ? tinted : multiply(group.color, tinted)) >>> 0;
  const light = withEmission(submit.light, group.emission);
  const faces = group.faces;
  for (let at = 0; at < faces.length; at += 23) {
    const fx = faces[at], fy = faces[at + 1], fz = faces[at + 2];
    let nx = normal[0] * fx + normal[3] * fy + normal[6] * fz;
    let ny = normal[1] * fx + normal[4] * fy + normal[7] * fz;
    let nz = normal[2] * fx + normal[5] * fy + normal[8] * fz;
    const length = Math.hypot(nx, ny, nz) || 1;
    nx /= length;
    ny /= length;
    nz /= length;
    for (let corner = 0; corner < 4; corner++) {
      const v = at + 3 + corner * 5;
      const x = faces[v], y = faces[v + 1], z = faces[v + 2];
      const [gu, gv] = special ? texturing.glint(...decalUv(x, y, z, fx, fy, fz)) : texturing.glint(u0 + faces[v + 3] * (u1 - u0), v0 + faces[v + 4] * (v1 - v0));
      out.vertex(
        matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12] + offset[0],
        matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13] + offset[1],
        matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14] + offset[2],
        faces[v + 3], faces[v + 4], color, submit.overlay >>> 0, light, nx, ny, nz, gu, gv,
      );
    }
  }
};

/** Bytes of a vertex of `World.Geometry`. */
const geometryStride = 44;

/** Writes the vertices of `geometry` of an entity at `offset` (relative to the eye) into `out`. */
const compileGeometry = (geometry: World.Geometry, offset: readonly [number, number, number], out: Writer) => {
  const bytes = new DataView(geometry.vertices.buffer, geometry.vertices.byteOffset, geometry.vertices.byteLength);
  const count = Math.floor(bytes.byteLength / geometryStride / 4) * 4;
  for (let index = 0; index < count; index++) {
    const at = index * geometryStride;
    const float = (offset: number) => bytes.getFloat32(at + offset, true);
    const word = (offset: number) => bytes.getUint32(at + offset, true);
    out.vertex(float(0) + offset[0], float(4) + offset[1], float(8) + offset[2], float(12), float(16), word(20), word(24), word(28), float(32), float(36), float(40));
  }
};

/** The texture of render types that draw without one (a leash): white. */
export const white = "minecraft:view/white";

class Writer {
  private buffer = new ArrayBuffer(stride * 4 * 256);
  private floats = new Float32Array(this.buffer);
  private bytes = new Uint8Array(this.buffer);
  private view = new DataView(this.buffer);
  vertices = 0;

  vertex(x: number, y: number, z: number, u: number, v: number, color: number, overlay: number, light: number, nx: number, ny: number, nz: number, gu = 0, gv = 0) {
    if ((this.vertices + 1) * stride > this.buffer.byteLength) {
      const grown = new ArrayBuffer(this.buffer.byteLength * 2);
      new Uint8Array(grown).set(this.bytes);
      this.buffer = grown;
      this.floats = new Float32Array(grown);
      this.bytes = new Uint8Array(grown);
      this.view = new DataView(grown);
    }
    const at = this.vertices * stride;
    this.floats.set([x, y, z, u, v], at / 4);
    // Colors as RGBA bytes from 0xAARRGGBB.
    this.bytes.set([(color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff, color >>> 24], at + 20);
    this.bytes.set([(overlay >>> 16) & 0xff, (overlay >>> 8) & 0xff, overlay & 0xff, overlay >>> 24], at + 24);
    this.view.setUint16(at + 28, light & 0xffff, true);
    this.view.setUint16(at + 30, light >>> 16, true);
    // `BufferBuilder.normalIntValue`: clamped, times 127, rounded toward zero.
    const pack = (value: number) => Math.trunc(Math.max(-1, Math.min(1, Math.fround(value))) * 127);
    this.view.setInt8(at + 32, pack(nx));
    this.view.setInt8(at + 33, pack(ny));
    this.view.setInt8(at + 34, pack(nz));
    this.view.setInt8(at + 35, 0);
    this.view.setFloat32(at + 36, gu, true);
    this.view.setFloat32(at + 40, gv, true);
    this.vertices++;
  }

  /**
   * The vertices written; with `sorted`, quads far from the eye first, as `VertexSorting.DISTANCE_TO_ORIGIN`
   * orders them: by the middle of their first and third corner, stable.
   */
  done(sorted = false) {
    if (!sorted) return this.bytes.slice(0, this.vertices * stride);
    const quads = this.vertices >> 2, floats = stride / 4;
    const distance = new Float32Array(quads);
    for (let quad = 0; quad < quads; quad++) {
      const a = quad * 4 * floats, c = a + 2 * floats;
      const x = Math.fround((this.floats[a] + this.floats[c]) / 2), y = Math.fround((this.floats[a + 1] + this.floats[c + 1]) / 2), z = Math.fround((this.floats[a + 2] + this.floats[c + 2]) / 2);
      distance[quad] = x * x + y * y + z * z;
    }
    const order: Array<number> = [];
    for (let quad = 0; quad < quads; quad++) order.push(quad);
    order.sort((a, b) => distance[b] - distance[a]);
    const out = new Uint8Array(quads * 4 * stride);
    for (let at = 0; at < order.length; at++) out.set(this.bytes.subarray(order[at] * 4 * stride, (order[at] + 1) * 4 * stride), at * 4 * stride);
    return out;
  }
}

export const make = Effect.fn("Entities.make")(function* (assets: Assets.Assets, clock: Clock.Clock = Clock.make(), animation?: Animation.Animation) {
  const run = yield* FiberSet.makeRuntime<never, unknown, unknown>();
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const warn = (message: string) => runSync(Effect.logWarning(message));
  /** By number; undefined for a model that did not hold together, so the numbers stay right. */
  let models: Array<Model | undefined> = [];
  let renderTypes: Array<World.RenderType> = [];
  let meshes: Array<Mesh | undefined> = [];
  const history = new Map<string, Array<Sample>>();
  /** Textures by name: the image, or undefined while it is read or when the JAR has none. */
  const textures = new Map<string, Png.Image | undefined>();
  let loading = 0;
  textures.set(white, { width: 1, height: 1, pixels: new Uint32Array([0xffffffff]) });
  /** Animated sprites, and their frames as images when shown. */
  const animated = new Map<string, Sprite.Contents>();
  const frames = new Map<string, Png.Image>();
  /** The texture `name` shows at client time `time`, and a name for that frame. */
  const frameOf = (name: string, time: number | undefined) => {
    const image = texture(name);
    const sprite = animated.get(name);
    const phase = sprite === undefined || time === undefined ? undefined : animation?.at(sprite, time);
    if (image === undefined || sprite === undefined || phase === undefined) return image === undefined ? undefined : { image, name };
    const key = `${name}#${phase.frame}`;
    let found = frames.get(key);
    if (found === undefined) frames.set(key, (found = Assets.frame(sprite, phase.frame)));
    return { image: found, name: key };
  };

  const texture = (name: string) => {
    if (textures.has(name)) return textures.get(name);
    textures.set(name, undefined);
    loading++;
    run(Assets.sprite(assets, name).pipe(
      // Pixels the stream sent in the meantime win over a texture the JAR does not have.
      Effect.tap((found) => Effect.sync(() => {
        if (found === undefined) return;
        if (found.animated === undefined) textures.set(name, found.image);
        else {
          animated.set(name, found.animated);
          textures.set(name, Assets.frame(found.animated, found.animated.animation.frames[0].index));
        }
      })),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => loading--)),
    ));
    return undefined;
  };

  const apply = (frame: World.Frame, arrived = performance.now()) => {
    switch (frame._tag) {
      case "Hello":
        models = [];
        renderTypes = [];
        meshes = [];
        history.clear();
        return;
      case "Models":
        for (const model of frame.models) {
          const prepared = prepare(model);
          if (prepared === undefined) warn(`Entities: model ${models.length} does not hold together; entities using it are not drawn`);
          models.push(prepared);
        }
        // Textures the client made come with the frame; the rest from the JAR.
        for (const made of frame.textures ?? []) {
          const [x, y, width, height] = made.region ?? [0, 0, made.width, made.height];
          if (made.pixels.byteLength !== width * height * 4 || x < 0 || y < 0 || x + width > made.width || y + height > made.height) continue;
          const pixels = new Uint32Array(made.pixels.slice().buffer);
          if (made.region === undefined) {
            textures.set(made.name, { width, height, pixels });
            continue;
          }
          // A part of a font page: into a copy of what the page had, so the renderer sees a new image.
          const before = textures.get(made.name);
          const page = before !== undefined && before.width === made.width && before.height === made.height ? new Uint32Array(before.pixels) : new Uint32Array(made.width * made.height);
          for (let row = 0; row < height; row++) page.set(pixels.subarray(row * width, (row + 1) * width), (y + row) * made.width + x);
          textures.set(made.name, { width: made.width, height: made.height, pixels: page });
        }
        renderTypes.push(...frame.renderTypes);
        for (const renderType of frame.renderTypes) if (renderType.texture !== null && !String.includes(renderType.texture, "/atlas/")) texture(renderType.texture);
        for (const mesh of frame.meshes ?? []) {
          const prepared = prepareMesh(mesh, renderTypes);
          if (prepared === undefined) warn(`Entities: mesh ${meshes.length} names unknown render types; it is not drawn`);
          meshes.push(prepared);
          for (const group of prepared?.groups ?? []) texture(group.sprite);
        }
        return;
      case "Entities": {
        clock.note(frame.time, arrived);
        const add = (id: string, entity: World.Entity | undefined) => {
          let samples = history.get(id);
          if (samples === undefined) history.set(id, (samples = []));
          if ((samples.at(-1)?.time ?? -Infinity) > frame.time) samples.length = 0;
          samples.push({ time: frame.time, entity });
          while (samples.length > 2 && samples[1].time < frame.time - Clock.kept) samples.shift();
        };
        let dropped = 0;
        for (const entity of frame.entities) {
          // Submits of models or render types this stream did not define (a publisher that went on
          // from an older state, say) are left out rather than drawn wrong.
          const submits = Array.filter(entity.submits, (submit) => known(models, renderTypes, submit));
          const meshSubmits = entity.meshes === undefined ? undefined : Array.filter(entity.meshes, (submit) => knownMesh(meshes, submit));
          const left = entity.submits.length - submits.length + (entity.meshes?.length ?? 0) - (meshSubmits?.length ?? 0);
          dropped += left;
          add(entity.id, left === 0 ? entity : { ...entity, submits, ...(meshSubmits === undefined ? {} : { meshes: meshSubmits }) });
          for (const submit of submits) if (submit.sprite !== undefined) texture(submit.sprite);
        }
        if (dropped > 0) warn(`Entities: left out ${dropped} submits of unknown models or render types`);
        for (const id of frame.removed) add(id, undefined);
        return;
      }
      default:
        return;
    }
  };

  /** Each entity as it stands at client time `time`. */
  const shown = function* (time: number | undefined): Generator<World.Entity> {
    for (const [id, samples] of history) {
      const last = samples.at(-1);
      if (last === undefined) continue;
      if (time === undefined || last.time <= time) {
        if (last.entity !== undefined) yield last.entity;
        // Gone long enough that no moment shown can need it.
        else if (time !== undefined && last.time < time - Clock.kept) history.delete(id);
        continue;
      }
      const found = Array.findFirstIndex(samples, (sample) => sample.time > time);
      // Never: the last sample is after `time`.
      if (Option.isNone(found)) continue;
      const after = found.value;
      // Before its first sample, as it was then: a late viewer's snapshot says it is there.
      if (after === 0) {
        if (samples[0].entity !== undefined) yield samples[0].entity;
        continue;
      }
      const from = samples[after - 1], to = samples[after];
      if (from.entity === undefined) continue;
      yield to.entity === undefined ? from.entity : interpolate(models, from.entity, to.entity, Clock.progress(from.time, to.time, time));
    }
  };

  const batches = (eye: readonly [number, number, number], now = performance.now()): ReadonlyArray<Batch> => {
    const groups = new Map<string, { renderType: World.RenderType; texture: string; image: Png.Image; glint?: Png.Image; writer: Writer; distance: number }>();
    /** The group of faces drawn with `renderType` and texture `name`; undefined while a texture is read. */
    const time = clock.at(now);
    const groupOf = (key: string, renderType: World.RenderType, name: string, distance: number) => {
      const frame = frameOf(name, time);
      const second = renderType.glint ?? renderType.samplers?.["Sampler1"];
      const glint = second === undefined ? undefined : texture(second);
      if (frame === undefined || (second !== undefined && glint === undefined)) return undefined;
      // An animated sprite's frames are textures of their own.
      key = `${key} ${frame.name}`;
      let group = groups.get(key);
      if (group === undefined) groups.set(key, (group = { renderType, texture: frame.name, image: frame.image, ...(glint === undefined ? {} : { glint }), writer: new Writer(), distance }));
      group.distance = Math.min(group.distance, distance);
      return group;
    };
    for (const entity of shown(time)) {
      const offset = [entity.position[0] - eye[0], entity.position[1] - eye[1], entity.position[2] - eye[2]] as const;
      for (const submit of entity.submits) {
        const renderType = renderTypes[submit.renderType], model = models[submit.model];
        const name = submit.sprite ?? renderType?.texture;
        if (renderType === undefined || model === undefined || name === undefined || name === null) continue;
        const distance = (offset[0] + submit.pose[12]) ** 2 + (offset[1] + submit.pose[13]) ** 2 + (offset[2] + submit.pose[14]) ** 2;
        // Blended faces sort by distance, each submit on its own, as the client sorts them.
        const key = renderType.blend === null ? `${submit.renderType} ${name}` : `${submit.renderType} ${name} ${entity.id} ${groups.size}`;
        const group = groupOf(key, renderType, name, distance);
        if (group === undefined) continue;
        // Whatever the stream held, one entity cannot stop the drawing: it is forgotten instead.
        const written = group.writer.vertices;
        if (Result.isFailure(Result.try(() => compile(model, renderType, submit, offset, group.writer)))) {
          group.writer.vertices = written;
          history.delete(entity.id);
        }
      }
      for (const geometry of entity.geometry ?? []) {
        const renderType = renderTypes[geometry.renderType];
        if (renderType === undefined || geometry.vertices.byteLength % geometryStride !== 0) continue;
        const name = geometry.sprite ?? renderType.texture ?? white;
        const distance = offset[0] ** 2 + offset[1] ** 2 + offset[2] ** 2;
        const key = renderType.blend === null ? `${geometry.renderType} ${name}` : `${geometry.renderType} ${name} ${entity.id} ${groups.size}`;
        const group = groupOf(key, renderType, name, distance);
        if (group === undefined) continue;
        compileGeometry(geometry, offset, group.writer);
      }
      for (const submit of entity.meshes ?? []) {
        const mesh = meshes[submit.mesh];
        if (mesh === undefined) continue;
        const distance = (offset[0] + submit.pose[12]) ** 2 + (offset[1] + submit.pose[13]) ** 2 + (offset[2] + submit.pose[14]) ** 2;
        for (const quads of mesh.groups) {
          const renderType = renderTypes[quads.renderType];
          const key = renderType.blend === null ? `${quads.renderType} ${quads.sprite}` : `${quads.renderType} ${quads.sprite} ${entity.id} ${groups.size}`;
          const group = groupOf(key, renderType, quads.sprite, distance);
          if (group === undefined) continue;
          compileQuads(quads, renderType, submit, offset, group.writer);
        }
      }
    }
    return Array.map(Array.fromIterable(groups.values()), ({ renderType, texture, image, glint, writer, distance }) => ({
      renderType,
      texture,
      image,
      ...(glint === undefined ? {} : { glint }),
      vertices: writer.done(renderType.sort === true),
      quads: writer.vertices / 4,
      distance,
    }));
  };

  return {
    apply,
    batches,
    stats: () => ({ entities: history.size, loading }),
  } satisfies Entities;
}) satisfies (...args: never) => Effect.Effect<Entities, never, Scope.Scope>;
