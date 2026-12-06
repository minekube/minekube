import { prepareShader } from "@vgpu/wgsl/prepare";
import { Array } from "effect";
import { dual } from "effect/Function";
import { type Draw, draw, type Gpu, uniforms } from "vgpu";
import * as Assets from "./Assets.ts";
import type * as Environment from "./Environment.ts";
import type * as Png from "./Png.ts";

/**
 * Clouds as `CloudRenderer` draws them: cells of 12 by 12 blocks from `clouds.png`, 4 blocks high
 * when fancy and flat when fast, drifting west with the game time, faded out by the cloud fog. The
 * faces are listed in the client's order, ring by ring around the camera's cell, since they blend
 * in that order; `clouds.vsh` and `clouds.fsh` are ported as they are.
 */

/** Which faces of a cell to list: the camera below, inside or above the clouds. */
export type Relative = "above" | "inside" | "below";

/** A face of a cell: its cell relative to the camera's, its direction (`Direction.get3DDataValue`), and flags. */
export interface Face {
  readonly x: number;
  readonly z: number;
  readonly direction: number;
  /** 16: an inside face, drawn the other way round; 32: shaded as a top face. */
  readonly flags: number;
}

/** A cell of the texture: 0 when empty, else 16 with a bit for each empty neighbor (north 8, east 4, south 2, west 1). */
export const cells = (image: Png.Image): Uint8Array => {
  const { width, height, pixels } = image;
  const empty = (x: number, y: number) => pixels[x + y * width] >>> 24 < 10;
  const mod = (value: number, by: number) => ((value % by) + by) % by;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (empty(x, y)) continue;
      // East and west wrap at the height, as the client's do.
      out[x + y * width] = 16 | (empty(x, mod(y - 1, height)) ? 8 : 0) | (empty(mod(x + 1, height), y) ? 4 : 0) | (empty(x, mod(y + 1, height)) ? 2 : 0) | (empty(mod(x - 1, height), y) ? 1 : 0);
    }
  }
  return out;
};

/** `buildMesh`: the faces around the cell at `centerX`, `centerZ`, ring by ring. */
export const faces: {
  (width: number, height: number, relative: Relative, centerX: number, centerZ: number, fancy: boolean, radius: number): (cellData: Uint8Array) => Array<Face>;
  (cellData: Uint8Array, width: number, height: number, relative: Relative, centerX: number, centerZ: number, fancy: boolean, radius: number): Array<Face>;
} = dual(8, (cellData: Uint8Array, width: number, height: number, relative: Relative, centerX: number, centerZ: number, fancy: boolean, radius: number): Array<Face> => {
  const out: Array<Face> = [];
  const mod = (value: number, by: number) => ((value % by) + by) % by;
  const cell = (x: number, z: number) => {
    const data = cellData[mod(centerX + x, width) + mod(centerZ + z, height) * width];
    if (data === 0) return;
    if (!fancy) return void out.push({ x, z, direction: 0, flags: 32 });
    if (relative !== "below") out.push({ x, z, direction: 1, flags: 0 });
    if (relative !== "above") out.push({ x, z, direction: 0, flags: 0 });
    if ((data & 8) !== 0 && z > 0) out.push({ x, z, direction: 2, flags: 0 });
    if ((data & 2) !== 0 && z < 0) out.push({ x, z, direction: 3, flags: 0 });
    if ((data & 1) !== 0 && x > 0) out.push({ x, z, direction: 4, flags: 0 });
    if ((data & 4) !== 0 && x < 0) out.push({ x, z, direction: 5, flags: 0 });
    if (Math.abs(x) <= 1 && Math.abs(z) <= 1) for (let direction = 0; direction < 6; direction++) out.push({ x, z, direction, flags: 16 });
  };
  for (let ring = 0; ring <= 2 * radius; ring++) {
    for (let x = 0 - ring; x <= ring; x++) {
      const z = ring - Math.abs(x);
      if (z < 0 || z > radius || x * x + z * z > radius * radius) continue;
      if (z !== 0) cell(x, -z);
      cell(x, z);
    }
  }
  return out;
});

const f = Math.fround;

/** Where the clouds are for the camera at `eye` at game time `ticks` (`CloudRenderer.prepare`). */
export interface Placed {
  readonly radius: number;
  readonly bottom: number;
  readonly relative: Relative;
  readonly cellX: number;
  readonly cellZ: number;
  readonly xInCell: number;
  readonly zInCell: number;
}

export const place: {
  (eye: readonly [number, number, number], ticks: number, width: number, height: number): (clouds: Environment.Clouds) => Placed;
  (clouds: Environment.Clouds, eye: readonly [number, number, number], ticks: number, width: number, height: number): Placed;
} = dual(5, (clouds: Environment.Clouds, eye: readonly [number, number, number], ticks: number, width: number, height: number): Placed => {
  const radius = Math.ceil(f(f(clouds.range * 16) / 12));
  const bottom = f(f(clouds.height) - eye[1]);
  const relative: Relative = f(bottom + 4) < 0 ? "above" : bottom > 0 ? "below" : "inside";
  const whole = Math.floor(ticks);
  const offset = f(f(whole % (width * 400)) + f(ticks - whole));
  let cloudX = eye[0] + f(offset * f(0.030000001));
  let cloudZ = eye[2] + f(3.96);
  cloudX -= Math.floor(cloudX / (width * 12)) * (width * 12);
  cloudZ -= Math.floor(cloudZ / (height * 12)) * (height * 12);
  const cellX = Math.floor(cloudX / 12), cellZ = Math.floor(cloudZ / 12);
  return { radius, bottom, relative, cellX, cellZ, xInCell: f(cloudX - f(cellX * 12)), zInCell: f(cloudZ - f(cellZ * 12)) };
});

/** `clouds.png` of the JAR. */
export const texture = (assets: Assets.Assets) => Assets.texture(assets, "minecraft:textures/environment/clouds.png");

/** The client's `clouds.vsh` and `clouds.fsh`: corners of a cell scaled to its size, shaded by direction, faded by the cloud fog. */
const shader = prepareShader(/* wgsl */ `
struct Info {
  projection: mat4x4f,
  viewRotation: mat4x4f,
  color: vec4f,
  offset: vec3f,
  cloudEnd: f32,
  cellSize: vec3f,
}
@group(0) @binding(0) var<uniform> info: Info;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) distance: f32,
  @location(1) color: vec4f,
}

@vertex fn vs_main(@location(0) corner: vec3f, @location(1) cell: vec2f, @location(2) shade: f32) -> VertexOut {
  var out: VertexOut;
  let pos = (corner * info.cellSize) + (vec3f(cell.x, 0.0, cell.y) * info.cellSize) + info.offset;
  var clip = info.projection * info.viewRotation * vec4f(pos, 1.0);
  // OpenGL depth (-w to w) to WebGPU depth (0 to w).
  clip.z = 0.5 * (clip.z + clip.w);
  out.position = clip;
  out.distance = length(pos);
  out.color = vec4f(shade, shade, shade, 1.0) * info.color;
  return out;
}

fn linearFog(distance: f32, start: f32, end: f32) -> f32 {
  if (distance <= start) { return 0.0; }
  if (distance >= end) { return 1.0; }
  return (distance - start) / (end - start);
}

@fragment fn fs_main(in: VertexOut) -> @location(0) vec4f {
  var color = in.color;
  color.a *= 1.0 - linearFog(in.distance, 0.0, info.cloudEnd);
  return color;
}
`, "clouds.wgsl");

/** The corners of each face by direction, as `clouds.vsh` unpacks them. */
const corners = [
  [[1, 0, 0], [1, 0, 1], [0, 0, 1], [0, 0, 0]],
  [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]],
  [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]],
  [[1, 0, 1], [1, 1, 1], [0, 1, 1], [0, 0, 1]],
  [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]],
  [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]],
] as const;
const shades = [0.7, 1, 0.8, 0.8, 0.9, 0.9];

/** Corner (3 floats), cell (2), shade (1). */
const stride = 24;
const layout: Array<GPUVertexBufferLayout> = [{
  arrayStride: stride,
  attributes: [
    { shaderLocation: 0, format: "float32x3", offset: 0 },
    { shaderLocation: 1, format: "float32x2", offset: 12 },
    { shaderLocation: 2, format: "float32", offset: 20 },
  ],
}];

export interface Clouds {
  /** The clouds' draw for this frame, if the client draws any. */
  readonly draw: (clouds: Environment.Clouds, fog: Environment.Fog, view: { readonly position: readonly [number, number, number]; readonly projection: ArrayLike<number>; readonly viewRotation: ArrayLike<number> }, ticks: number) => Draw | undefined;
}

export const make: {
  (image: Png.Image): (gpu: Gpu) => Clouds;
  (gpu: Gpu, image: Png.Image): Clouds;
} = dual(2, (gpu: Gpu, image: Png.Image): Clouds => {
  const cellData = cells(image);
  const info = uniforms(gpu, { projection: new Float32Array(16), viewRotation: new Float32Array(16), color: new Float32Array(4), offset: new Float32Array(3), cloudEnd: 0, cellSize: new Float32Array(3) });
  let built: { readonly key: string; readonly draw: Draw | undefined; readonly buffers: ReadonlyArray<GPUBuffer> } | undefined;
  const build = (list: ReadonlyArray<Face>, fancy: boolean) => {
    if (list.length === 0) return { draw: undefined, buffers: [] };
    const vertices = new Float32Array(list.length * 4 * (stride / 4));
    const indices = new Uint32Array(list.length * 6);
    Array.forEach(list, ({ x, z, direction, flags }, face) => {
      const shade = (flags & 32) !== 0 ? shades[1] : shades[direction];
      for (let vertex = 0; vertex < 4; vertex++) {
        const corner = corners[direction][(flags & 16) !== 0 ? 3 - vertex : vertex];
        vertices.set([...corner, x, z, shade], (face * 4 + vertex) * (stride / 4));
      }
      indices.set(Array.map([0, 1, 2, 0, 2, 3], (at) => face * 4 + at), face * 6);
    });
    const buffer = (data: ArrayBufferView<ArrayBuffer>, usage: number) => {
      const created = gpu.gpu.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
      gpu.gpu.queue.writeBuffer(created, 0, data);
      return created;
    };
    const vertexBuffer = buffer(vertices, GPUBufferUsage.VERTEX), indexBuffer = buffer(indices, GPUBufferUsage.INDEX);
    return {
      draw: draw(gpu, {
        shader,
        label: "clouds",
        geometry: { vertexBuffers: [vertexBuffer], vertexBufferLayouts: layout, indexBuffer, indexFormat: "uint32", indexCount: indices.length, instanceCount: 1 },
        // Fast clouds are seen from both sides.
        cull: fancy ? "back" : "none",
        depth: { compare: "greater-equal" },
        blend: { color: { src: "src-alpha", dst: "one-minus-src-alpha", op: "add" }, alpha: { src: "one", dst: "one-minus-src-alpha", op: "add" } },
        set: { info },
      }),
      buffers: [vertexBuffer, indexBuffer],
    };
  };
  return {
    draw: (clouds, fog, view, ticks) => {
      if (clouds.status === "OFF" || clouds.color >>> 24 === 0) return undefined;
      const fancy = clouds.status === "FANCY";
      const placed = place(clouds, view.position, ticks, image.width, image.height);
      const key = `${placed.cellX} ${placed.cellZ} ${placed.relative} ${fancy} ${placed.radius}`;
      if (built?.key !== key) {
        built?.draw?.dispose();
        for (const buffer of built?.buffers ?? []) buffer.destroy();
        built = { key, ...build(faces(cellData, image.width, image.height, placed.relative, placed.cellX, placed.cellZ, fancy, placed.radius), fancy) };
      }
      const color = clouds.color;
      info.set({
        projection: Float32Array.from(view.projection),
        viewRotation: Float32Array.from(view.viewRotation),
        color: new Float32Array(Array.map([(color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff, color >>> 24], (channel) => channel / 255)),
        offset: new Float32Array([-placed.xInCell, placed.bottom, -placed.zInCell]),
        cloudEnd: fog.cloudEnd,
        cellSize: new Float32Array([12, 4, 12]),
      });
      return built.draw;
    },
  };
});
