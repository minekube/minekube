import { prepareShader } from "@vgpu/wgsl/prepare";
import { Effect } from "effect";
import { type Draw, draw, type Gpu, sampler, type Texture, texture, uniforms } from "vgpu";
import * as Assets from "./Assets.ts";
import type * as Environment from "./Environment.ts";
import type * as Png from "./Png.ts";
import * as Random from "./Random.ts";
import type * as World from "./World.ts";

/**
 * Rain and snow as `WeatherEffectRenderer` draws them: a quad down each column the client lists
 * (`World.Weather`), turned to face the camera's column, fading toward the radius, rain sliding down
 * at the column's own speed and snow drifting, both from the game time and the client's random seed
 * of the column's position. Drawn with a port of `particle.vsh` and `particle.fsh`, after the clouds.
 */

const f = Math.fround;

/** A column as the client lists it. */
export interface Column {
  readonly x: number;
  readonly z: number;
  readonly bottom: number;
  readonly top: number;
  /** Packed light coordinates (block light times 16, sky light times 16 shifted by 16), for snow brightened as `createSnowColumnInstance` does. */
  readonly light: number;
  readonly snow: boolean;
}

/** What to draw: how strong, the radius, the columns. */
export interface State {
  readonly intensity: number;
  readonly radius: number;
  readonly columns: ReadonlyArray<Column>;
}

/** The columns of a `Weather` frame's bytes. */
export const columns = (bytes: Uint8Array): Array<Column> => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Array<Column> = [];
  for (let at = 0; at + 14 <= bytes.length; at += 14) {
    const light = view.getUint8(at + 12);
    out.push({ x: view.getInt32(at, true), z: view.getInt32(at + 4, true), bottom: view.getInt16(at + 8, true), top: view.getInt16(at + 10, true), light: ((light & 15) << 4) | ((light >> 4) << 20), snow: view.getUint8(at + 13) === 1 });
  }
  return out;
};

/** Follows the `Weather` frames of a stream. */
export const follow = () => {
  let state: State = { intensity: 0, radius: 0, columns: [] };
  return {
    apply: (frame: World.Weather) => {
      state = { intensity: frame.intensity, radius: frame.radius, columns: frame.columns === undefined ? state.columns : columns(frame.columns) };
    },
    clear: () => void (state = { intensity: 0, radius: 0, columns: [] }),
    state: () => state,
  };
};

/** `columnSizeX` and `columnSizeZ`: a column's width across the line to the camera's column. */
const sizes = (() => {
  const x = new Float32Array(1024), z = new Float32Array(1024);
  for (let row = 0; row < 32; row++) {
    for (let column = 0; column < 32; column++) {
      const deltaX = column - 16, deltaZ = row - 16;
      const distance = f(Math.sqrt(f(f(deltaX * deltaX) + f(deltaZ * deltaZ))));
      x[row * 32 + column] = f(-deltaZ / distance);
      z[row * 32 + column] = f(deltaX / distance);
    }
  }
  return { x, z };
})();

/** What a column draws with from its seeded random source: rain's speed, snow's drift. */
interface Seeded {
  readonly speed: number;
  readonly u: readonly [double: number, gaussian: number];
  readonly v: readonly [double: number, gaussian: number];
}
const seeded = (x: number, z: number, snow: boolean): Seeded => {
  const seed = (Math.imul(Math.imul(x, x), 3121) + Math.imul(x, 45238971)) ^ (Math.imul(Math.imul(z, z), 418711) + Math.imul(z, 13761));
  const random = Random.make(BigInt(seed | 0));
  if (!snow) return { speed: f(3 + random.nextFloat()), u: [0, 0], v: [0, 0] };
  const u = [random.nextDouble(), random.nextGaussian()] as const;
  return { speed: 0, u, v: [random.nextDouble(), random.nextGaussian()] };
};

/**
 * The quads of every column for the camera at `eye` at game time `ticks`, rain first, as
 * `prepareInstances` writes them: position relative to the eye (3 floats), texture coordinates (2),
 * alpha (1), and light (packed); four corners a column.
 */
export const quads = (state: State, eye: readonly [number, number, number], ticks: number, cache: Map<string, Seeded> = new Map()) => {
  const whole = Math.floor(ticks), partial = f(ticks - whole);
  const wrapped = whole & 131071;
  const radiusSquared = f(state.radius * state.radius);
  const cameraX = Math.floor(eye[0]), cameraZ = Math.floor(eye[2]);
  const out: Array<{ readonly snow: boolean; readonly corners: ReadonlyArray<readonly [number, number, number, number, number]>; readonly alpha: number; readonly light: number }> = [];
  for (const column of state.columns) {
    const key = `${column.x} ${column.z} ${column.snow}`;
    let random = cache.get(key);
    if (random === undefined) cache.set(key, (random = seeded(column.x, column.z, column.snow)));
    // The light comes as the client keeps it: for snow, already brightened.
    let uOffset = 0, vOffset: number;
    const light = column.light;
    if (!column.snow) {
      const tickOffset = (Math.imul(Math.imul(column.x, column.x), 3121) + Math.imul(column.x, 45238971) + Math.imul(Math.imul(column.z, column.z), 418711) + Math.imul(column.z, 13761)) & 0xff;
      const offset = f(f(f(-f(wrapped + tickOffset + partial)) / 32) * random.speed);
      vOffset = f(offset % 32);
    } else {
      const time = f(wrapped + partial);
      uOffset = f(random.u[0] + f(f(time * f(0.01)) * f(random.u[1])));
      const v = f(random.v[0] + f(f(time * f(random.v[1])) * f(0.001)));
      vOffset = f(f(f(-f(f(whole & 511) + partial)) / 512) + v);
    }
    const relativeX = f(column.x + 0.5 - eye[0]), relativeZ = f(column.z + 0.5 - eye[2]);
    const distanceSquared = f(f(relativeX * relativeX) + f(relativeZ * relativeZ));
    const maxAlpha = column.snow ? f(0.8) : 1;
    const alpha = f(f(maxAlpha + f(Math.min(f(distanceSquared / radiusSquared), 1) * f(0.5 - maxAlpha))) * f(state.intensity));
    const index = (column.z - cameraZ + 16) * 32 + column.x - cameraX + 16;
    const halfX = f(sizes.x[index]! / 2), halfZ = f(sizes.z[index]! / 2);
    const x0 = f(relativeX - halfX), x1 = f(relativeX + halfX), z0 = f(relativeZ - halfZ), z1 = f(relativeZ + halfZ);
    const y1 = f(column.top - eye[1]), y0 = f(column.bottom - eye[1]);
    const u0 = f(uOffset + 0), u1 = f(uOffset + 1);
    const v0 = f(f(column.bottom * 0.25) + vOffset), v1 = f(f(column.top * 0.25) + vOffset);
    out.push({
      snow: column.snow,
      corners: [[x0, y1, z0, u0, v0], [x1, y1, z1, u1, v0], [x1, y0, z1, u1, v1], [x0, y0, z0, u0, v1]],
      alpha: Math.floor(f(alpha * 255)) & 0xff,
      light,
    });
  }
  return out;
};

/** `rain.png` and `snow.png` of the JAR. */
export const textures = Effect.fn("Weather.textures")(function* (assets: Assets.Assets) {
  const rain = yield* Assets.texture(assets, "minecraft:textures/environment/rain.png");
  const snow = yield* Assets.texture(assets, "minecraft:textures/environment/snow.png");
  return rain === undefined || snow === undefined ? undefined : { rain, snow };
});

/** The client's `particle.vsh` and `particle.fsh`. */
const shader = prepareShader(/* wgsl */ `
struct Globals {
  projection: mat4x4f,
  viewRotation: mat4x4f,
  fogColor: vec4f,
  fogEnvironmentalStart: f32,
  fogEnvironmentalEnd: f32,
  fogRenderDistanceStart: f32,
  fogRenderDistanceEnd: f32,
}
@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var image: texture_2d<f32>;
@group(0) @binding(2) var imageSampler: sampler;
@group(0) @binding(3) var lightmap: texture_2d<f32>;
@group(0) @binding(4) var lightmapSampler: sampler;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) spherical: f32,
  @location(1) cylindrical: f32,
  @location(2) uv: vec2f,
  @location(3) color: vec4f,
}

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f, @location(3) light: vec2u) -> VertexOut {
  var out: VertexOut;
  var clip = globals.projection * globals.viewRotation * vec4f(position, 1.0);
  // OpenGL depth (-w to w) to WebGPU depth (0 to w).
  clip.z = 0.5 * (clip.z + clip.w);
  out.position = clip;
  out.spherical = length(position);
  out.cylindrical = max(length(position.xz), abs(position.y));
  out.uv = uv;
  // \`sample_lightmap\`.
  let lightUv = clamp(vec2f(light) / 256.0 + 0.5 / 16.0, vec2f(0.5 / 16.0), vec2f(15.5 / 16.0));
  out.color = color * textureSampleLevel(lightmap, lightmapSampler, lightUv, 0.0);
  return out;
}

fn linearFog(distance: f32, start: f32, end: f32) -> f32 {
  if (distance <= start) { return 0.0; }
  if (distance >= end) { return 1.0; }
  return (distance - start) / (end - start);
}

@fragment fn fs_main(in: VertexOut) -> @location(0) vec4f {
  let color = textureSample(image, imageSampler, in.uv) * in.color;
  if (color.a < 0.1) { discard; }
  let fog = max(linearFog(in.spherical, globals.fogEnvironmentalStart, globals.fogEnvironmentalEnd), linearFog(in.cylindrical, globals.fogRenderDistanceStart, globals.fogRenderDistanceEnd));
  return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), color.a);
}
`, "weather.wgsl");

/** The client's `PARTICLE` format: position, texture coordinates, color (4 bytes), light (2 x u16). */
const stride = 28;
const layout: Array<GPUVertexBufferLayout> = [{
  arrayStride: stride,
  attributes: [
    { shaderLocation: 0, format: "float32x3", offset: 0 },
    { shaderLocation: 1, format: "float32x2", offset: 12 },
    { shaderLocation: 2, format: "unorm8x4", offset: 20 },
    { shaderLocation: 3, format: "uint16x2", offset: 24 },
  ],
}];

export interface Weather {
  /** The draws for this frame: rain, then snow. */
  readonly draws: (state: State, fog: Environment.Fog, view: { readonly position: readonly [number, number, number]; readonly projection: ArrayLike<number>; readonly viewRotation: ArrayLike<number> }, ticks: number) => ReadonlyArray<{ readonly draw: Draw; readonly first: number; readonly count: number }>;
}

export const make = (gpu: Gpu, images: { readonly rain: Png.Image; readonly snow: Png.Image }, lightmap: Texture, lightmapSampler: GPUSampler): Weather => {
  const upload = (image: Png.Image) => {
    const made = texture(gpu, { kind: "2d", size: [image.width, image.height], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
    const rgba = new Uint8Array(image.pixels.length * 4);
    image.pixels.forEach((pixel, at) => rgba.set([(pixel >>> 16) & 0xff, (pixel >>> 8) & 0xff, pixel & 0xff, pixel >>> 24], at * 4));
    gpu.gpu.queue.writeTexture({ texture: made.gpu }, rgba, { bytesPerRow: image.width * 4 }, [image.width, image.height]);
    return made;
  };
  // `AbstractTexture`'s sampler: repeating, nearest.
  const imageSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
  const globals = uniforms(gpu, { projection: new Float32Array(16), viewRotation: new Float32Array(16), fogColor: new Float32Array(4), fogEnvironmentalStart: 0, fogEnvironmentalEnd: 0, fogRenderDistanceStart: 0, fogRenderDistanceEnd: 0 });
  const cache = new Map<string, Seeded>();
  let capacity = 0;
  let vertexBuffer: GPUBuffer | undefined, indexBuffer: GPUBuffer | undefined;
  let made: { readonly rain: Draw; readonly snow: Draw } | undefined;
  const ensure = (columns: number) => {
    if (columns <= capacity && made !== undefined) return made;
    made?.rain.dispose();
    made?.snow.dispose();
    vertexBuffer?.destroy();
    indexBuffer?.destroy();
    capacity = Math.max(columns, capacity * 2, 64);
    vertexBuffer = gpu.gpu.createBuffer({ size: capacity * 4 * stride, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    indexBuffer = gpu.gpu.createBuffer({ size: capacity * 6 * 4, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    const indices = new Uint32Array(capacity * 6);
    for (let quad = 0; quad < capacity; quad++) indices.set([0, 1, 2, 0, 2, 3].map((at) => quad * 4 + at), quad * 6);
    gpu.gpu.queue.writeBuffer(indexBuffer, 0, indices);
    const one = (image: Png.Image, label: string) => draw(gpu, {
      shader,
      label,
      geometry: { vertexBuffers: [vertexBuffer!], vertexBufferLayouts: layout, indexBuffer: indexBuffer!, indexFormat: "uint32", indexCount: capacity * 6, instanceCount: 1 },
      cull: "none",
      depth: { compare: "greater-equal", write: false },
      blend: { color: { src: "src-alpha", dst: "one-minus-src-alpha", op: "add" }, alpha: { src: "one", dst: "one-minus-src-alpha", op: "add" } },
      set: { globals, image: upload(image), imageSampler, lightmap, lightmapSampler },
    });
    made = { rain: one(images.rain, "rain"), snow: one(images.snow, "snow") };
    return made;
  };
  return {
    draws: (state, fog, view, ticks) => {
      if (state.intensity <= 0 || state.columns.length === 0) return [];
      const list = quads(state, view.position, ticks, cache);
      const draws = ensure(list.length);
      const data = new ArrayBuffer(list.length * 4 * stride);
      const floats = new Float32Array(data), bytes = new Uint8Array(data), words = new Uint16Array(data);
      list.forEach(({ corners, alpha, light }, quad) => {
        corners.forEach(([x, y, z, u, v], corner) => {
          const at = (quad * 4 + corner) * stride;
          floats.set([x, y, z, u, v], at / 4);
          bytes.set([255, 255, 255, alpha], at + 20);
          words[at / 2 + 12] = light & 0xffff;
          words[at / 2 + 13] = light >>> 16;
        });
      });
      gpu.gpu.queue.writeBuffer(vertexBuffer!, 0, data);
      globals.set({
        projection: Float32Array.from(view.projection),
        viewRotation: Float32Array.from(view.viewRotation),
        fogColor: new Float32Array(fog.color),
        fogEnvironmentalStart: fog.environmentalStart,
        fogEnvironmentalEnd: fog.environmentalEnd,
        fogRenderDistanceStart: fog.renderDistanceStart,
        fogRenderDistanceEnd: fog.renderDistanceEnd,
      });
      const rain = list.filter((quad) => !quad.snow).length;
      return [
        ...(rain > 0 ? [{ draw: draws.rain, first: 0, count: rain }] : []),
        ...(rain < list.length ? [{ draw: draws.snow, first: rain, count: list.length - rain }] : []),
      ];
    },
  };
};
