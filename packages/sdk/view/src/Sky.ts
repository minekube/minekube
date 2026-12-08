import { prepareShader } from "@vgpu/wgsl/prepare";
import { Array, Effect, String } from "effect";
import { dual } from "effect/Function";
import { type Draw, draw, type Gpu, sampler, texture, uniforms } from "vgpu";
import * as Assets from "./Assets.ts";
import type * as Environment from "./Environment.ts";
import type * as Png from "./Png.ts";
import * as Random from "./Random.ts";

/**
 * The sky as `SkyRenderer` draws it, from what the client says of it (`Environment.Sky`). In the
 * overworld: the sky disc in the sky color under fog, the sunrise and sunset fan, sun and moon from
 * the celestial textures, the stars the client places with its own random seed, and the dark lower
 * half below the horizon. In the End: the box of `end_sky.png` around the eye, and the End flash
 * where the client has one. Drawn first, without depth, as the client's sky pass.
 */

/** The client's `sky`, `position_color`, `position_tex`, `stars` and `position_tex_color` shaders, chosen by `mode`. */
const shader = prepareShader(/* wgsl */ `
struct Globals {
  projection: mat4x4f,
  fogColor: vec4f,
  skyEnd: f32,
}
struct Part {
  modelView: mat4x4f,
  modulator: vec4f,
}
@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var<uniform> part: Part;
@group(0) @binding(2) var image: texture_2d<f32>;
@group(0) @binding(3) var imageSampler: sampler;
// 0: sky disc with fog, 1: vertex color, 2: texture, 3: the modulator alone, 4: texture times vertex color.
override mode: u32 = 0u;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) sphericalDistance: f32,
  @location(1) cylindricalDistance: f32,
  @location(2) color: vec4f,
  @location(3) uv: vec2f,
}

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f) -> VertexOut {
  var out: VertexOut;
  var clip = globals.projection * part.modelView * vec4f(position, 1.0);
  // OpenGL depth (-w to w) to WebGPU depth (0 to w).
  clip.z = 0.5 * (clip.z + clip.w);
  out.position = clip;
  out.sphericalDistance = length(position);
  out.cylindricalDistance = max(length(position.xz), abs(position.y));
  out.color = color;
  out.uv = uv;
  return out;
}

fn linearFog(distance: f32, start: f32, end: f32) -> f32 {
  if (distance <= start) { return 0.0; }
  if (distance >= end) { return 1.0; }
  return (distance - start) / (end - start);
}

@fragment fn fs_main(in: VertexOut) -> @location(0) vec4f {
  let sampled = textureSample(image, imageSampler, in.uv);
  if (mode == 0u) {
    let fog = max(linearFog(in.sphericalDistance, 0.0, globals.skyEnd), linearFog(in.cylindricalDistance, globals.skyEnd, globals.skyEnd));
    return vec4f(mix(part.modulator.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), part.modulator.a);
  }
  if (mode == 1u) {
    if (in.color.a == 0.0) { discard; }
    return in.color * part.modulator;
  }
  if (mode == 2u) {
    if (sampled.a == 0.0) { discard; }
    return sampled * part.modulator;
  }
  if (mode == 4u) {
    let color = sampled * in.color;
    if (color.a == 0.0) { discard; }
    return color * part.modulator;
  }
  return part.modulator;
}
`, "sky.wgsl");

/** Position (3 floats), texture coordinates (2), color (4). */
const stride = 36;
const layout: Array<GPUVertexBufferLayout> = [{
  arrayStride: stride,
  attributes: [
    { shaderLocation: 0, format: "float32x3", offset: 0 },
    { shaderLocation: 1, format: "float32x2", offset: 12 },
    { shaderLocation: 2, format: "float32x4", offset: 20 },
  ],
}];

type Vertex = readonly [x: number, y: number, z: number, u?: number, v?: number, r?: number, g?: number, b?: number, a?: number];
const f = Math.fround;

/** Triangles of a fan, a list of quads, as vertices. */
const fan = (vertices: ReadonlyArray<Vertex>) => Array.flatMap(vertices.slice(1, -1), (vertex, at) => [vertices[0], vertex, vertices[at + 2]]);
const quads = (vertices: ReadonlyArray<Vertex>) => {
  const out: Array<Vertex> = [];
  for (let at = 0; at + 4 <= vertices.length; at += 4) out.push(vertices[at], vertices[at + 1], vertices[at + 2], vertices[at], vertices[at + 2], vertices[at + 3]);
  return out;
};
const pack = (vertices: ReadonlyArray<Vertex>) => {
  const out = new Float32Array(vertices.length * (stride / 4));
  Array.forEach(vertices, ([x, y, z, u = 0, v = 0, r = 1, g = 1, b = 1, a = 1], at) => out.set([x, y, z, u, v, r, g, b, a], at * (stride / 4)));
  return out;
};

/** `Mth.sin` and `Mth.cos`: a table of 65536 sines, looked up by the angle's step, wrapped. */
const table = (step: number) => f(Math.sin((((Math.trunc(step) % 65536) + 65536) % 65536) / 10430.378350470453));
const sin = (value: number) => table(value * 10430.378350470453);
const cos = (value: number) => table(value * 10430.378350470453 + 16384);

/** `buildSkyDisc`: a fan around the eye at height `y`. */
const skyDisc = (y: number): Array<Vertex> => {
  const x = Math.sign(y) * 512;
  const out: Array<Vertex> = [[0, y, 0]];
  for (let degrees = -180; degrees <= 180; degrees += 45) {
    const angle = f(degrees * f(Math.PI / 180));
    out.push([f(x * cos(angle)), y, f(512 * sin(angle))]);
  }
  return out;
};

/** `buildSunriseFan`: white in the middle, clear at the rim. */
const sunriseFan = (): Array<Vertex> => {
  const out: Array<Vertex> = [[0, 100, 0, 0, 0, 1, 1, 1, 1]];
  for (let at = 0; at <= 16; at++) {
    const angle = f(f(at * f(Math.PI * 2)) / 16);
    const s = sin(angle), c = cos(angle);
    out.push([f(s * 120), f(c * 120), f(-c * 40), 0, 0, 1, 1, 1, 0]);
  }
  return out;
};

/** `buildStars`: 1500 tries at a star on the sphere of radius 100, with the client's seed. */
const stars = (): Array<Vertex> => {
  const source = Random.make(10842n);
  const out: Array<Vertex> = [];
  for (let at = 0; at < 1500; at++) {
    const x = f(f(source.nextFloat() * 2) - 1), y = f(f(source.nextFloat() * 2) - 1), z = f(f(source.nextFloat() * 2) - 1);
    const size = f(0.15 + f(source.nextFloat() * f(0.1)));
    const lengthSquared = f(f(f(x * x) + f(y * y)) + f(z * z));
    if (lengthSquared <= f(0.010000001) || lengthSquared >= 1) continue;
    const scale = f(f(1 / f(Math.sqrt(lengthSquared))) * 100);
    const center = [f(x * scale), f(y * scale), f(z * scale)] as const;
    const zRot = f(source.nextDouble() * f(Math.PI) * 2);
    // `Matrix3f.rotateTowards(-center, up)`: columns left, up, direction; then `rotateZ(-zRot)`.
    const length = Math.hypot(...center);
    const dir = Array.map(center, (value) => -value / length);
    // up (0, 1, 0) cross direction.
    let left = [dir[2], 0, -dir[0]];
    const leftLength = Math.hypot(...left);
    left = Array.map(left, (value) => value / leftLength);
    const up = [dir[1] * left[2] - dir[2] * left[1], dir[2] * left[0] - dir[0] * left[2], dir[0] * left[1] - dir[1] * left[0]];
    const c = Math.cos(-zRot), s = Math.sin(-zRot);
    const column0 = Array.map(left, (value, axis) => value * c + up[axis] * s), column1 = Array.map(left, (value, axis) => -value * s + up[axis] * c);
    const at = (axis: number, a: number, b: number) => f(column0[axis] * a + column1[axis] * b + center[axis]);
    const corner = (a: number, b: number): Vertex => [at(0, a, b), at(1, a, b), at(2, a, b)];
    out.push(corner(size, -size), corner(size, size), corner(-size, size), corner(-size, -size));
  }
  return out;
};

/** `buildEndSky`: six faces of a box of 200 around the eye, the texture 16 times along each, in a dark gray. */
const endSky = (): Array<Vertex> => {
  const gray = 0x28 / 255;
  const face: ReadonlyArray<readonly [number, number, number, number, number]> = [[-100, -100, -100, 0, 0], [-100, -100, 100, 0, 16], [100, -100, 100, 16, 16], [100, -100, -100, 16, 0]];
  const turns: ReadonlyArray<(x: number, y: number, z: number) => readonly [number, number, number]> = [
    (x, y, z) => [x, y, z],
    // `rotationX(PI / 2)`, `rotationX(-PI / 2)`, `rotationX(PI)`, `rotationZ(PI / 2)`, `rotationZ(-PI / 2)`.
    (x, y, z) => [x, -z, y],
    (x, y, z) => [x, z, -y],
    (x, y, z) => [x, -y, -z],
    (x, y, z) => [-y, x, z],
    (x, y, z) => [y, -x, z],
  ];
  return Array.flatMap(turns, (turn) => Array.map(face, ([x, y, z, u, v]): Vertex => [...turn(x, y, z), u, v, gray, gray, gray, 1]));
};

/** Column-major 4 by 4 matrices. */
type Matrix = ArrayLike<number>;
const multiply = (a: Matrix, b: Matrix): Array<number> => {
  const out = Array.makeBy(16, () => 0);
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) out[column * 4 + row] += a[k * 4 + row] * b[column * 4 + k];
  return out;
};
const rotateX = (angle: number): Matrix => [1, 0, 0, 0, 0, Math.cos(angle), Math.sin(angle), 0, 0, -Math.sin(angle), Math.cos(angle), 0, 0, 0, 0, 1];
const rotateY = (angle: number): Matrix => [Math.cos(angle), 0, -Math.sin(angle), 0, 0, 1, 0, 0, Math.sin(angle), 0, Math.cos(angle), 0, 0, 0, 0, 1];
const rotateZ = (angle: number): Matrix => [Math.cos(angle), Math.sin(angle), 0, 0, -Math.sin(angle), Math.cos(angle), 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const translate = (x: number, y: number, z: number): Matrix => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const scale = (x: number, y: number, z: number): Matrix => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
const degrees = Math.PI / 180;

/** The celestial textures of the JAR by their sprite name (`sun`, `moon/full_moon`, `end_flash`), and the End's sky as `end_sky`. */
export const celestials = Effect.fn("Sky.celestials")(function* (assets: Assets.Assets) {
  const root = "assets/minecraft/textures/environment/celestial/";
  const names = Array.map(
    Array.filter(assets.archive.entries.keys(), (name) => String.startsWith(name, root) && String.endsWith(name, ".png")),
    (name) => String.slice(name, root.length, -4),
  );
  const out = new Map<string, Png.Image>();
  for (const name of names) {
    const image = yield* Assets.texture(assets, `minecraft:textures/environment/celestial/${name}.png`);
    if (image !== undefined) out.set(name, image);
  }
  const end = yield* Assets.texture(assets, "minecraft:textures/environment/end_sky.png");
  if (end !== undefined) out.set("end_sky", end);
  return out;
});

export interface Sky {
  /** The draws of the sky for this frame, in order. */
  readonly draws: (sky: Environment.Sky, fog: Environment.Fog, projection: Matrix, viewRotation: Matrix) => ReadonlyArray<Draw>;
}

export const make: {
  (textures: ReadonlyMap<string, Png.Image>): (gpu: Gpu) => Sky;
  (gpu: Gpu, textures: ReadonlyMap<string, Png.Image>): Sky;
} = dual(2, (gpu: Gpu, textures: ReadonlyMap<string, Png.Image>): Sky => {
  const buffer = (vertices: ReadonlyArray<Vertex>) => {
    const data = pack(vertices);
    const created = gpu.gpu.createBuffer({ size: Math.max(16, data.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    gpu.gpu.queue.writeBuffer(created, 0, data);
    return { buffer: created, count: vertices.length };
  };
  const unit = [[-1, 0, -1], [1, 0, -1], [1, 0, 1], [-1, 0, 1]] as const;
  const geometry = {
    top: buffer(fan(skyDisc(16))),
    bottom: buffer(fan(skyDisc(-16))),
    sunrise: buffer(fan(sunriseFan())),
    // `buildCelestialQuad`, and the moon turned around (`buildMoonPhases`).
    sun: buffer(quads(Array.map(unit, ([x, y, z], at): Vertex => [x, y, z, [0, 1, 1, 0][at], [0, 0, 1, 1][at]]))),
    moon: buffer(quads(Array.map(unit, ([x, y, z], at): Vertex => [x, y, z, [1, 0, 0, 1][at], [1, 1, 0, 0][at]]))),
    stars: buffer(quads(stars())),
    end: buffer(quads(endSky())),
  };
  const images = new Map<string, ReturnType<typeof texture>>();
  const image = (name: string) => {
    let found = images.get(name);
    const pixels = textures.get(name) ?? textures.get("sun");
    if (found === undefined && pixels !== undefined) {
      found = texture(gpu, { kind: "2d", size: [pixels.width, pixels.height], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
      const rgba = new Uint8Array(pixels.pixels.length * 4);
      pixels.pixels.forEach((pixel, at) => rgba.set([(pixel >>> 16) & 0xff, (pixel >>> 8) & 0xff, pixel & 0xff, pixel >>> 24], at * 4));
      gpu.gpu.queue.writeTexture({ texture: found.gpu }, rgba, { bytesPerRow: pixels.width * 4 }, [pixels.width, pixels.height]);
      images.set(name, found);
    }
    return found;
  };
  const imageSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  const repeatSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
  const globals = uniforms(gpu, { projection: new Float32Array(16), fogColor: new Float32Array(4), skyEnd: 0 });
  const translucent = { color: { src: "src-alpha", dst: "one-minus-src-alpha", op: "add" }, alpha: { src: "one", dst: "one-minus-src-alpha", op: "add" } } as const;
  const overlay = { color: { src: "src-alpha", dst: "one", op: "add" }, alpha: { src: "one", dst: "zero", op: "add" } } as const;
  const parts = new Map<string, { readonly draw: Draw; readonly part: ReturnType<typeof uniforms> }>();
  const part = (name: string, shape: { readonly buffer: GPUBuffer; readonly count: number }, mode: number, blend: typeof translucent | typeof overlay | undefined, textureName = "sun", repeat = false) => {
    let found = parts.get(name);
    if (found === undefined) {
      const picture = image(textureName);
      // Without the texture (or the sun's) in the JAR, the part is not drawn.
      if (picture === undefined) return undefined;
      const values = uniforms(gpu, { modelView: new Float32Array(16), modulator: new Float32Array(4) });
      const made = draw(gpu, {
        shader,
        label: `sky ${name}`,
        geometry: { vertexBuffers: [shape.buffer], vertexBufferLayouts: layout, vertexCount: shape.count },
        cull: "none",
        depth: false,
        constants: { mode },
        ...(blend === undefined ? {} : { blend }),
        set: { globals, part: values, image: picture, imageSampler: repeat ? repeatSampler : imageSampler },
      });
      parts.set(name, (found = { draw: made, part: values }));
    }
    return found;
  };
  const set = (found: { readonly draw: Draw; readonly part: ReturnType<typeof uniforms> } | undefined, modelView: Matrix, modulator: ReadonlyArray<number>): ReadonlyArray<Draw> => {
    if (found === undefined) return [];
    found.part.set({ modelView: Float32Array.from(modelView), modulator: new Float32Array(modulator) });
    return [found.draw];
  };

  return {
    draws: (sky, fog, projection, viewRotation) => {
      if ((sky.skybox !== "OVERWORLD" && sky.skybox !== "END") || textures.size === 0) return [];
      globals.set({ projection: Float32Array.from(projection), fogColor: new Float32Array(fog.color), skyEnd: fog.skyEnd });
      if (sky.skybox === "END") {
        const out = [...set(part("end", geometry.end, 4, translucent, "end_sky", true), viewRotation, [1, 1, 1, 1])];
        const [intensity = 0, xAngle = 0, yAngle = 0] = sky.endFlash ?? [];
        if (intensity > f(1e-5)) {
          // `renderEndFlash`: turned toward where the flash is, 100 up, 60 wide.
          const pose = multiply(multiply(viewRotation, rotateY((180 - yAngle) * degrees)), rotateX((-90 - xAngle) * degrees));
          out.push(...set(part("end flash", geometry.sun, 2, overlay, "end_flash"), multiply(multiply(pose, translate(0, 100, 0)), scale(60, 1, 60)), [intensity, intensity, intensity, intensity]));
        }
        return out;
      }
      const out: Array<Draw> = [...set(part("disc", geometry.top, 0, undefined), viewRotation, [...sky.skyColor, 1])];
      const [r = 0, g = 0, b = 0, alpha = 0] = sky.sunriseColor;
      if (alpha > f(0.001)) {
        const turn = sin(sky.sunAngle) < 0 ? 180 : 0;
        const pose = multiply(rotateX(90 * degrees), rotateZ((turn + 90) * degrees));
        out.push(...set(part("sunrise", geometry.sunrise, 1, translucent), multiply(multiply(viewRotation, pose), scale(1, 1, alpha)), [r, g, b, alpha]));
      }
      const around = multiply(viewRotation, rotateY(-90 * degrees));
      const body = (angle: number, size: number) => multiply(multiply(multiply(around, rotateX(angle)), translate(0, 100, 0)), scale(size, 1, size));
      out.push(...set(part("sun", geometry.sun, 2, overlay), body(sky.sunAngle, 30), [1, 1, 1, sky.rainBrightness]));
      out.push(...set(part(sky.moon, geometry.moon, 2, overlay, sky.moon), body(sky.moonAngle, 20), [1, 1, 1, sky.rainBrightness]));
      if (sky.starBrightness > 0) {
        const brightness = sky.starBrightness;
        out.push(...set(part("stars", geometry.stars, 3, overlay), multiply(around, rotateX(sky.starAngle)), [brightness, brightness, brightness, brightness]));
      }
      if (sky.darkDisc) out.push(...set(part("dark", geometry.bottom, 0, undefined), multiply(viewRotation, translate(0, 12, 0)), [0, 0, 0, 1]));
      return out;
    },
  };
});
