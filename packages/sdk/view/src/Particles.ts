import { Array, Effect, FiberSet, String } from "effect";
import { dual } from "effect/Function";
import { type Draw, draw, type Gpu, sampler, type Texture, texture, uniforms } from "vgpu";
import * as Assets from "./Assets.ts";
import * as Atlas from "./Atlas.ts";
import type * as Environment from "./Environment.ts";
import * as Particle from "./Particle.ts";
import type * as Png from "./Png.ts";
import * as Sprite from "./Sprite.ts";
import type * as World from "./World.ts";

/**
 * Particles as the client draws them (`QuadParticleRenderState.renderRotatedQuad`), from what it
 * said of them this tick (`World.Particles`): each a square of its size around its position, turned
 * as the client turned it from facing the camera, moved and grown between where it was at the start
 * and at the end of the tick. Their sprites, read from the JAR as they first show, go into an atlas
 * of their own.
 */

const f = Math.fround;

/** A particle's corners in the client's order (`renderRotatedQuad`): x and y of the square, and which of u0/u1 and v0/v1. */
const corners = [[1, -1, 1, 1], [1, 1, 1, 0], [-1, 1, 0, 0], [-1, -1, 0, 1]] as const;

export interface Particles {
  /** Takes a frame of the stream. */
  readonly apply: (frame: World.Frame) => void;
  /**
   * The particles for the eye at `eye` turned by `viewRotation`, `partial` of the way through their
   * tick, as `PARTICLE` vertices relative to the eye: opaque ones first, then blended ones.
   */
  readonly build: (eye: readonly [number, number, number], viewRotation: ArrayLike<number>, partial: (since: number) => number) => {
    readonly atlas: Atlas.Atlas | undefined;
    readonly vertices: ArrayBuffer;
    readonly opaque: number;
    readonly translucent: number;
  };
  /** Particles drawn, and sprites still read from the JAR. */
  readonly stats: () => { readonly particles: number; readonly loading: number };
}

export const make = Effect.fn("Particles.make")(function* (assets: Assets.Assets) {
  const run = yield* FiberSet.makeRuntime<never, unknown, unknown>();
  let names: Array<string> = [];
  let current: World.Particles | undefined;
  const images = new Map<string, Png.Image | undefined>();
  let loading = 0;
  let atlas: Atlas.Atlas | undefined;
  let stale = false;

  /** The image of `<atlas> <sprite>`, read from the JAR the first time it is asked for. */
  const image = (key: string) => {
    if (images.has(key)) return images.get(key);
    images.set(key, undefined);
    const [atlasName, sprite = ""] = String.split(key, " ");
    const atlasId = String.replace(String.replace(atlasName, /^minecraft:textures\/atlas\//, ""), /\.png$/, "");
    const file = assets.atlases.get(atlasId)?.get(String.replace(sprite, /^minecraft:/, ""));
    if (file === undefined) return undefined;
    loading++;
    run(Assets.texture(assets, `minecraft:${String.slice(file, "assets/minecraft/".length)}`).pipe(
      Effect.tap((found) => Effect.sync(() => {
        if (found === undefined) return;
        images.set(key, found);
        stale = true;
      })),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => loading--)),
    ));
    return undefined;
  };

  const apply = (frame: World.Frame) => {
    if (frame._tag === "Hello") {
      names = [];
      current = undefined;
      return;
    }
    if (frame._tag !== "Particles") return;
    for (const name of frame.sprites ?? []) {
      names.push(name);
      image(name);
    }
    current = frame.particles.length === 0 ? undefined : frame;
  };

  const build: Particles["build"] = (eye, viewRotation, partial) => {
    if (stale) {
      stale = false;
      atlas = Atlas.stitch(Array.flatMap(Array.fromIterable(images), ([key, found]) => (found === undefined ? [] : [Sprite.contents(key, found, undefined)])), 0);
    }
    const frame = current;
    const stitched = atlas;
    if (frame === undefined || stitched === undefined) return { atlas: stitched, vertices: new ArrayBuffer(0), opaque: 0, translucent: 0 };
    const bytes = new DataView(frame.particles.buffer, frame.particles.byteOffset, frame.particles.byteLength);
    const count = frame.particles.byteLength / 56;
    const progress = partial(frame.time);
    // The camera's rotation, row by row: the view rotation (column-major) turned back.
    const r = viewRotation;
    const c0 = r[0], c1 = r[1], c2 = r[2], c3 = r[4], c4 = r[5], c5 = r[6], c6 = r[8], c7 = r[9], c8 = r[10];
    const shiftX = frame.eye[0] - eye[0], shiftY = frame.eye[1] - eye[1], shiftZ = frame.eye[2] - eye[2];
    const out = new ArrayBuffer(count * 4 * Particle.stride);
    const floats = new Float32Array(out), colors = new Uint8Array(out), words = new Uint16Array(out);
    let written = 0;
    const write = (at: number) => {
      const sprite = names[bytes.getUint16(at + 48, true) & 0x7fff];
      if (sprite === undefined || !stitched.regions.has(sprite)) return;
      const moved = (axis: number) => {
        const start = bytes.getFloat32(at + axis * 4, true), end = bytes.getFloat32(at + 12 + axis * 4, true);
        return start + progress * (end - start);
      };
      const px = moved(0) + shiftX, py = moved(1) + shiftY, pz = moved(2) + shiftZ;
      const quaternion = (part: number) => bytes.getInt16(at + 24 + part * 2, true) / 32767;
      const qx = quaternion(0), qy = quaternion(1), qz = quaternion(2), qw = quaternion(3);
      const startSize = bytes.getFloat32(at + 32, true), endSize = bytes.getFloat32(at + 36, true);
      const size = f(startSize + progress * (endSize - startSize));
      const uv = (part: number) => bytes.getUint16(at + 40 + part * 2, true) / 65535;
      const u0 = uv(0), u1 = uv(1), v0 = uv(2), v1 = uv(3);
      const block = bytes.getUint8(at + 50), sky = bytes.getUint8(at + 51);
      const color = bytes.getUint32(at + 52, true);
      for (let corner = 0; corner < 4; corner++) {
        const [nx, ny, useU1, useV1] = corners[corner];
        // The quaternion turns (nx, ny, 0), then the camera.
        const tx = 2 * -(qz * ny), ty = 2 * (qz * nx), tz = 2 * (qx * ny - qy * nx);
        const turnedX = nx + qw * tx + (qy * tz - qz * ty), turnedY = ny + qw * ty + (qz * tx - qx * tz), turnedZ = 0 + qw * tz + (qx * ty - qy * tx);
        const worldX = c0 * turnedX + c1 * turnedY + c2 * turnedZ;
        const worldY = c3 * turnedX + c4 * turnedY + c5 * turnedZ;
        const worldZ = c6 * turnedX + c7 * turnedY + c8 * turnedZ;
        const [u, v] = Atlas.uv(stitched, sprite, useU1 === 1 ? u1 : u0, useV1 === 1 ? v1 : v0);
        const vertex = (written * 4 + corner) * Particle.stride;
        floats.set([worldX * size + px, worldY * size + py, worldZ * size + pz, u, v], vertex / 4);
        colors.set([(color >>> 16) & 0xff, (color >>> 8) & 0xff, color & 0xff, color >>> 24], vertex + 20);
        words[vertex / 2 + 12] = block;
        words[vertex / 2 + 13] = sky;
      }
      written++;
    };
    const blended = (particle: number) => (bytes.getUint16(particle * 56 + 48, true) & 0x8000) !== 0;
    for (let particle = 0; particle < count; particle++) if (!blended(particle)) write(particle * 56);
    const opaque = written;
    for (let particle = 0; particle < count; particle++) if (blended(particle)) write(particle * 56);
    return { atlas, vertices: out.slice(0, written * 4 * Particle.stride), opaque, translucent: written - opaque };
  };

  return { apply, build, stats: () => ({ particles: current === undefined ? 0 : current.particles.byteLength / 56, loading }) } satisfies Particles;
});

type Drawn = { readonly draw: Draw; readonly first: number; readonly count: number } | undefined;

/** The particle draws of a frame, with the GPU's buffers they use. */
export interface Renderer {
  /** The opaque and the blended draws of this frame, each with its range of quads. */
  readonly draws: (
    built: ReturnType<Particles["build"]>,
    fog: Environment.Fog,
    view: { readonly projection: ArrayLike<number>; readonly viewRotation: ArrayLike<number> },
  ) => { readonly opaque: Drawn; readonly translucent: Drawn };
}

/** Draws particles on the GPU: an opaque and a blended draw, each with the particle atlas. */
export const renderer: {
  (lightmap: Texture, lightmapSampler: GPUSampler): (gpu: Gpu) => Renderer;
  (gpu: Gpu, lightmap: Texture, lightmapSampler: GPUSampler): Renderer;
} = dual(3, (gpu: Gpu, lightmap: Texture, lightmapSampler: GPUSampler): Renderer => {
  const globals = uniforms(gpu, { projection: new Float32Array(16), viewRotation: new Float32Array(16), fogColor: new Float32Array(4), fogEnvironmentalStart: 0, fogEnvironmentalEnd: 0, fogRenderDistanceStart: 0, fogRenderDistanceEnd: 0 });
  // The client's atlases: clamped, nearest.
  const atlasSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  let shown: Atlas.Atlas | undefined;
  let draws: { readonly opaque: Draw; readonly translucent: Draw } | undefined;
  let capacity = 0;
  let buffers: { readonly vertex: GPUBuffer; readonly index: GPUBuffer } | undefined;
  const prepare = (atlas: Atlas.Atlas, quads: number) => {
    if (atlas === shown && quads <= capacity && draws !== undefined && buffers !== undefined) return { draws, vertexBuffer: buffers.vertex };
    draws?.opaque.dispose();
    draws?.translucent.dispose();
    if (quads > capacity || buffers === undefined) {
      buffers?.vertex.destroy();
      buffers?.index.destroy();
      capacity = Math.max(quads, capacity * 2, 256);
      buffers = {
        vertex: gpu.gpu.createBuffer({ size: capacity * 4 * Particle.stride, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }),
        index: gpu.gpu.createBuffer({ size: capacity * 6 * 4, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST }),
      };
      const indices = new Uint32Array(capacity * 6);
      for (let quad = 0; quad < capacity; quad++) indices.set(Array.map([0, 1, 2, 0, 2, 3], (at) => quad * 4 + at), quad * 6);
      gpu.gpu.queue.writeBuffer(buffers.index, 0, indices);
    }
    const { vertex: vertexBuffer, index: indexBuffer } = buffers;
    shown = atlas;
    const image = texture(gpu, { kind: "2d", size: [atlas.width, atlas.height], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
    gpu.gpu.queue.writeTexture({ texture: image.gpu }, atlas.levels[0], { bytesPerRow: atlas.width * 4 }, [atlas.width, atlas.height]);
    const one = (blended: boolean) => draw(gpu, {
      shader: Particle.shader,
      label: blended ? "translucent particles" : "opaque particles",
      geometry: { vertexBuffers: [vertexBuffer], vertexBufferLayouts: Particle.layout, indexBuffer, indexFormat: "uint32", indexCount: capacity * 6, instanceCount: 1 },
      cull: "back",
      depth: { compare: "greater-equal" },
      ...(blended ? { blend: { color: { src: "src-alpha", dst: "one-minus-src-alpha", op: "add" }, alpha: { src: "one", dst: "one-minus-src-alpha", op: "add" } } } as const : {}),
      set: { globals, image, imageSampler: atlasSampler, lightmap, lightmapSampler },
    });
    draws = { opaque: one(false), translucent: one(true) };
    return { draws, vertexBuffer };
  };
  return {
    /** The opaque and the blended draws of this frame, each with its range of quads. */
    draws: (built: ReturnType<Particles["build"]>, fog: Environment.Fog, view: { readonly projection: ArrayLike<number>; readonly viewRotation: ArrayLike<number> }) => {
      const quads = built.opaque + built.translucent;
      if (built.atlas === undefined || quads === 0) return { opaque: undefined, translucent: undefined };
      const { draws: made, vertexBuffer } = prepare(built.atlas, quads);
      gpu.gpu.queue.writeBuffer(vertexBuffer, 0, built.vertices);
      globals.set({
        projection: Float32Array.from(view.projection),
        viewRotation: Float32Array.from(view.viewRotation),
        fogColor: new Float32Array(fog.color),
        fogEnvironmentalStart: fog.environmentalStart,
        fogEnvironmentalEnd: fog.environmentalEnd,
        fogRenderDistanceStart: fog.renderDistanceStart,
        fogRenderDistanceEnd: fog.renderDistanceEnd,
      });
      return {
        opaque: built.opaque === 0 ? undefined : { draw: made.opaque, first: 0, count: built.opaque },
        translucent: built.translucent === 0 ? undefined : { draw: made.translucent, first: built.opaque, count: built.translucent },
      };
    },
  };
});
