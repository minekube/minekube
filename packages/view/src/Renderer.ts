import { prepareShader } from "@vgpu/wgsl/prepare";
import { Data, Effect, type Scope } from "effect";
import { draw, frameLoop, type Gpu, init, sampler, surface, texture } from "vgpu";
import type * as Atlas from "./Atlas.ts";
import * as Environment from "./Environment.ts";
import * as Mesh from "./Mesh.ts";

/**
 * Draws meshes of baked blocks with WebGPU the way the client draws terrain, ported from its own
 * shaders in the JAR (`terrain.vsh`, `terrain.fsh`, `fog.glsl`, `sample_lightmap.glsl`,
 * `texture_sampling.glsl`): the atlas sampled linearly with mipmaps through `sampleNearest`, which
 * keeps texels sharp and smooths only their edges, the vertex color times the lightmap, cutout
 * faces discarded below alpha 0.5 and translucent ones blended and cut below 0.1, fog by distance,
 * back faces culled. A free camera flies: click to look around, WASD to move, space and shift for
 * up and down, the wheel for speed. A fixed view uses the client's own matrices.
 */

export class NoWebGpu extends Data.TaggedError("NoWebGpu")<{ readonly message: string }> {}

const shader = prepareShader(/* wgsl */ `
struct Globals {
  projection: mat4x4f,
  viewRotation: mat4x4f,
  cameraPosition: vec3f,
  fogEnvironmentalStart: f32,
  fogColor: vec4f,
  fogEnvironmentalEnd: f32,
  fogRenderDistanceStart: f32,
  fogRenderDistanceEnd: f32,
  textureSize: vec2f,
}
@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var atlasSampler: sampler;
@group(0) @binding(3) var lightmap: texture_2d<f32>;
@group(0) @binding(4) var lightmapSampler: sampler;
override cutout: f32 = 0.0;
override blended: bool = false;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) sphericalDistance: f32,
  @location(1) cylindricalDistance: f32,
  @location(2) color: vec4f,
  @location(3) uv: vec2f,
}

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f, @location(3) light: vec2u) -> VertexOut {
  var out: VertexOut;
  let pos = position - globals.cameraPosition;
  var clip = globals.projection * globals.viewRotation * vec4f(pos, 1.0);
  // OpenGL depth (-w to w) to WebGPU depth (0 to w); reversed, as in the client: near is 1.
  clip.z = 0.5 * (clip.z + clip.w);
  out.position = clip;
  out.sphericalDistance = length(pos);
  out.cylindricalDistance = max(length(pos.xz), abs(pos.y));
  let lightUv = clamp(vec2f(light) / 256.0 + 0.5 / 16.0, vec2f(0.5 / 16.0), vec2f(15.5 / 16.0));
  out.color = color * textureSampleLevel(lightmap, lightmapSampler, lightUv, 0.0);
  out.uv = uv;
  return out;
}

fn sampleNearest(uv: vec2f, pixelSize: vec2f) -> vec4f {
  let du = dpdx(uv);
  let dv = dpdy(uv);
  let texelScreenSize = sqrt(du * du + dv * dv);
  let uvTexelCoords = uv / pixelSize;
  let texelCenter = round(uvTexelCoords) - 0.5;
  var texelOffset = uvTexelCoords - texelCenter;
  texelOffset = clamp((texelOffset - 0.5) * pixelSize / texelScreenSize + 0.5, vec2f(0.0), vec2f(1.0));
  return textureSampleGrad(atlas, atlasSampler, (texelCenter + texelOffset) * pixelSize, du, dv);
}

fn linearFog(distance: f32, start: f32, end: f32) -> f32 {
  if (distance <= start) { return 0.0; }
  if (distance >= end) { return 1.0; }
  return (distance - start) / (end - start);
}

@fragment fn fs_main(in: VertexOut) -> @location(0) vec4f {
  let color = sampleNearest(in.uv, 1.0 / globals.textureSize) * in.color;
  if (color.a < cutout) { discard; }
  let fog = max(
    linearFog(in.sphericalDistance, globals.fogEnvironmentalStart, globals.fogEnvironmentalEnd),
    linearFog(in.cylindricalDistance, globals.fogRenderDistanceStart, globals.fogRenderDistanceEnd),
  );
  // Solid and cutout faces are drawn without blending; their alpha says nothing.
  return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), select(1.0, color.a, blended));
}
`, "terrain.wgsl");

export interface Camera {
  x: number;
  y: number;
  z: number;
  /** Degrees; 0 looks south (+z), 90 west, as in Minecraft. */
  yaw: number;
  /** Degrees; positive looks down. */
  pitch: number;
}

/** Where the eye is and how it projects, as the client keeps it (`CameraRenderState`). Column-major. */
export interface View {
  readonly position: readonly [number, number, number];
  readonly viewRotation: ArrayLike<number>;
  readonly projection: ArrayLike<number>;
}

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/**
 * The view of a free camera: Minecraft's 70 degree field of view, and its projection: OpenGL
 * depth, reversed (near is 1), with no far plane.
 */
const cameraView = (camera: Camera, aspect: number): View => {
  const near = 0.05;
  const f = 1 / Math.tan(radians(70) / 2);
  const projection = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 1, -1, 0, 0, 2 * near, 0];
  const yaw = radians(camera.yaw), pitch = radians(camera.pitch);
  // Forward in Minecraft: yaw 0 is +z, positive pitch looks down.
  const forward = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)] as const;
  const right = [-Math.cos(yaw), 0, -Math.sin(yaw)] as const;
  const up = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ] as const;
  const viewRotation = [right[0], up[0], -forward[0], 0, right[1], up[1], -forward[1], 0, right[2], up[2], -forward[2], 0, 0, 0, 0, 1];
  return { position: [camera.x, camera.y, camera.z], viewRotation, projection };
};

const buffer = (gpu: Gpu, data: ArrayBuffer | Uint32Array, usage: number) => {
  const created = gpu.gpu.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage: usage | GPUBufferUsage.COPY_DST });
  if (data.byteLength > 0) gpu.gpu.queue.writeBuffer(created, 0, data instanceof Uint32Array ? data : new Uint8Array(data));
  return created;
};

/** Keys held and mouse movement, for the camera. */
const controls = (canvas: HTMLCanvasElement, camera: Camera) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const held = new Set<string>();
      let speed = 10;
      const keydown = (event: KeyboardEvent) => held.add(event.code);
      const keyup = (event: KeyboardEvent) => held.delete(event.code);
      const blur = () => held.clear();
      const click = () => void canvas.requestPointerLock({ unadjustedMovement: true }).catch(() => canvas.requestPointerLock());
      const move = (event: MouseEvent) => {
        if (document.pointerLockElement !== canvas) return;
        camera.yaw += event.movementX * 0.15;
        camera.pitch = Math.max(-90, Math.min(90, camera.pitch + event.movementY * 0.15));
      };
      const wheel = (event: WheelEvent) => {
        speed = Math.max(1, Math.min(100, speed * (event.deltaY < 0 ? 1.25 : 0.8)));
        event.preventDefault();
      };
      window.addEventListener("keydown", keydown);
      window.addEventListener("keyup", keyup);
      window.addEventListener("blur", blur);
      canvas.addEventListener("click", click);
      document.addEventListener("mousemove", move);
      canvas.addEventListener("wheel", wheel, { passive: false });
      const step = (seconds: number) => {
        const yaw = radians(camera.yaw);
        const forward = [-Math.sin(yaw), Math.cos(yaw)] as const;
        const distance = speed * seconds * (held.has("ControlLeft") ? 2 : 1);
        const ahead = (held.has("KeyW") ? 1 : 0) - (held.has("KeyS") ? 1 : 0);
        const aside = (held.has("KeyD") ? 1 : 0) - (held.has("KeyA") ? 1 : 0);
        camera.x += (forward[0] * ahead - forward[1] * aside) * distance;
        camera.z += (forward[1] * ahead + forward[0] * aside) * distance;
        camera.y += ((held.has("Space") ? 1 : 0) - (held.has("ShiftLeft") ? 1 : 0)) * distance;
      };
      const release = () => {
        window.removeEventListener("keydown", keydown);
        window.removeEventListener("keyup", keyup);
        window.removeEventListener("blur", blur);
        canvas.removeEventListener("click", click);
        document.removeEventListener("mousemove", move);
        canvas.removeEventListener("wheel", wheel);
        if (document.pointerLockElement === canvas) document.exitPointerLock();
      };
      return { step, release };
    }),
    ({ release }) => Effect.sync(release),
  );

/** What to draw and from where: a free `Camera` the user flies, or a fixed `View` from the client. */
export interface Scene {
  readonly atlas: Atlas.Atlas;
  readonly layers: Mesh.Layers;
  readonly environment: Environment.Environment;
  readonly eye: Camera | View;
  /** Clear to transparent instead of the fog color, to compare only the blocks. */
  readonly transparent?: boolean;
  /** Pixels per CSS pixel; defaults to the screen's, at most 2. */
  readonly dpr?: number;
}

/** Draws `scene` on `canvas` until the Scope closes. */
export const run = Effect.fn("Renderer.run")(function* (canvas: HTMLCanvasElement, scene: Scene) {
  const { atlas, layers, environment, eye } = scene;
  if (navigator.gpu === undefined) return yield* new NoWebGpu({ message: "This browser has no WebGPU." });
  const gpu = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => init(), catch: (cause) => new NoWebGpu({ message: String(cause) }) }),
    (gpu) => Effect.sync(() => gpu.dispose()),
  );
  const fog = environment.fog.color;
  const screen = surface(gpu, canvas, {
    depth: true,
    dpr: scene.dpr ?? [1, 2],
    alphaMode: scene.transparent ? "premultiplied" : "opaque",
    clearColor: scene.transparent ? [0, 0, 0, 0] : [fog[0], fog[1], fog[2], 1],
  });

  const atlasTexture = texture(gpu, {
    kind: "2d",
    size: [atlas.width, atlas.height],
    format: "rgba8unorm",
    usage: ["texture_binding", "copy_dst"],
    mipLevelCount: atlas.levels.length,
  });
  atlas.levels.forEach((pixels, level) => {
    const width = Math.max(1, atlas.width >> level), height = Math.max(1, atlas.height >> level);
    gpu.gpu.queue.writeTexture({ texture: atlasTexture.gpu, mipLevel: level }, pixels as Uint8Array<ArrayBuffer>, { bytesPerRow: width * 4 }, [width, height]);
  });
  // The client's chunk layer sampler: linear, linear between mip levels, clamped.
  const atlasSampler = sampler(gpu, { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  const lightmapTexture = texture(gpu, { kind: "2d", size: [16, 16], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
  gpu.gpu.queue.writeTexture({ texture: lightmapTexture.gpu }, Environment.lightmap(environment.lightmap) as Uint8Array<ArrayBuffer>, { bytesPerRow: 64 }, [16, 16]);
  const lightmapSampler = sampler(gpu, { magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });

  const layout: GPUVertexBufferLayout = {
    arrayStride: Mesh.stride,
    attributes: [
      { shaderLocation: 0, format: "float32x3", offset: 0 },
      { shaderLocation: 1, format: "float32x2", offset: 12 },
      { shaderLocation: 2, format: "unorm8x4", offset: 20 },
      { shaderLocation: 3, format: "uint16x2", offset: 24 },
    ],
  };
  const draws = (["SOLID", "CUTOUT", "TRANSLUCENT"] as const).flatMap((name) => {
    const mesh = layers[name];
    if (mesh.quads === 0) return [];
    return [draw(gpu, {
      shader,
      label: name,
      geometry: {
        vertexBuffers: [buffer(gpu, mesh.vertices, GPUBufferUsage.VERTEX)],
        vertexBufferLayouts: [layout],
        indexBuffer: buffer(gpu, mesh.indices, GPUBufferUsage.INDEX),
        indexFormat: "uint32",
        indexCount: mesh.indices.length,
      },
      cull: "back",
      depth: { compare: "greater-equal" },
      constants: { cutout: name === "SOLID" ? 0 : name === "CUTOUT" ? 0.5 : 0.1, blended: name === "TRANSLUCENT" },
      ...(name === "TRANSLUCENT" ? { blend: "alpha" as const } : {}),
      set: { atlas: atlasTexture, atlasSampler, lightmap: lightmapTexture, lightmapSampler },
    })];
  });

  const fixed = "projection" in eye ? eye : undefined;
  const fly = fixed === undefined ? yield* controls(canvas, eye as Camera) : undefined;
  let last = performance.now();
  const loop = frameLoop(gpu, (frame) => {
    const now = performance.now();
    fly?.step(Math.min(0.1, (now - last) / 1000));
    last = now;
    const view = fixed ?? cameraView(eye as Camera, canvas.width / Math.max(1, canvas.height));
    const globals = {
      projection: new Float32Array(view.projection),
      viewRotation: new Float32Array(view.viewRotation),
      cameraPosition: new Float32Array(view.position),
      fogColor: new Float32Array(environment.fog.color),
      fogEnvironmentalStart: environment.fog.environmentalStart,
      fogEnvironmentalEnd: environment.fog.environmentalEnd,
      fogRenderDistanceStart: environment.fog.renderDistanceStart,
      fogRenderDistanceEnd: environment.fog.renderDistanceEnd,
      textureSize: new Float32Array([atlas.width, atlas.height]),
    };
    for (const d of draws) d.set({ globals });
    frame.pass({ target: screen, clearDepth: 0 }, (pass) => {
      for (const d of draws) pass.draw(d);
    });
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => loop.stop()));
  return yield* Effect.never;
}) satisfies (...args: never) => Effect.Effect<never, NoWebGpu, Scope.Scope>;
