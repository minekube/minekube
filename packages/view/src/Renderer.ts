import { prepareShader } from "@vgpu/wgsl/prepare";
import { Data, Effect, type Scope } from "effect";
import { draw, frameLoop, type Gpu, init, sampler, surface, texture } from "vgpu";
import type * as Atlas from "./Atlas.ts";
import * as Mesh from "./Mesh.ts";

/**
 * Draws meshes of baked blocks with WebGPU, the way the client draws terrain (`terrain.vsh`,
 * `terrain.fsh`, `RenderPipelines`): the atlas sampled nearest with mipmaps, colors in the same
 * gamma space, cutout faces discarded below alpha 0.5, translucent ones blended and cut below 0.1,
 * back faces culled. The camera flies: click to look around, WASD to move, space and shift for up
 * and down, the wheel for speed.
 */

export class NoWebGpu extends Data.TaggedError("NoWebGpu")<{ readonly message: string }> {}

const shader = prepareShader(/* wgsl */ `
struct Camera { viewProjection: mat4x4f }
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var atlasSampler: sampler;
override cutout: f32 = 0.0;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) color: vec4f,
}

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f) -> VertexOut {
  var out: VertexOut;
  out.position = camera.viewProjection * vec4f(position, 1.0);
  out.uv = uv;
  out.color = color;
  return out;
}

@fragment fn fs_main(in: VertexOut) -> @location(0) vec4f {
  let color = textureSample(atlas, atlasSampler, in.uv) * in.color;
  if (color.a < cutout) { discard; }
  return color;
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

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** Column-major view-projection for WebGPU (depth 0 to 1), Minecraft's 70 degree field of view. */
const viewProjection = (camera: Camera, aspect: number) => {
  const fov = radians(70), near = 0.05, far = 1024;
  const f = 1 / Math.tan(fov / 2);
  const projection = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far / (near - far), -1, 0, 0, (near * far) / (near - far), 0];
  const yaw = radians(camera.yaw), pitch = radians(camera.pitch);
  // Forward in Minecraft: yaw 0 is +z, positive pitch looks down.
  const forward = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const right = [-Math.cos(yaw), 0, -Math.sin(yaw)];
  const upward = [
    right[1]! * forward[2]! - right[2]! * forward[1]!,
    right[2]! * forward[0]! - right[0]! * forward[2]!,
    right[0]! * forward[1]! - right[1]! * forward[0]!,
  ];
  const eye = [camera.x, camera.y, camera.z];
  const dot = (a: ReadonlyArray<number>) => a[0]! * eye[0]! + a[1]! * eye[1]! + a[2]! * eye[2]!;
  const view = [
    right[0]!, upward[0]!, -forward[0]!, 0,
    right[1]!, upward[1]!, -forward[1]!, 0,
    right[2]!, upward[2]!, -forward[2]!, 0,
    -dot(right), -dot(upward), dot(forward), 1,
  ];
  const out = new Float32Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += projection[k * 4 + row]! * view[column * 4 + k]!;
      out[column * 4 + row] = sum;
    }
  }
  return out;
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

/** Draws `layers` on `canvas` until the Scope closes. */
export const run = Effect.fn("Renderer.run")(function* (canvas: HTMLCanvasElement, atlas: Atlas.Atlas, layers: Mesh.Layers, camera: Camera) {
  if (navigator.gpu === undefined) return yield* new NoWebGpu({ message: "This browser has no WebGPU." });
  const gpu = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => init(), catch: (cause) => new NoWebGpu({ message: String(cause) }) }),
    (gpu) => Effect.sync(() => gpu.dispose()),
  );
  const screen = surface(gpu, canvas, { depth: true, dpr: [1, 2], clearColor: [0.47, 0.65, 1, 1] });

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
  const atlasSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });

  const layout: GPUVertexBufferLayout = {
    arrayStride: Mesh.stride,
    attributes: [
      { shaderLocation: 0, format: "float32x3", offset: 0 },
      { shaderLocation: 1, format: "float32x2", offset: 12 },
      { shaderLocation: 2, format: "unorm8x4", offset: 20 },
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
      constants: { cutout: name === "SOLID" ? 0 : name === "CUTOUT" ? 0.5 : 0.1 },
      ...(name === "TRANSLUCENT" ? { blend: "alpha" as const } : {}),
      set: { atlas: atlasTexture, atlasSampler },
    })];
  });

  const { step } = yield* controls(canvas, camera);
  let last = performance.now();
  const loop = frameLoop(gpu, (frame) => {
    const now = performance.now();
    step(Math.min(0.1, (now - last) / 1000));
    last = now;
    const matrix = viewProjection(camera, canvas.width / Math.max(1, canvas.height));
    for (const d of draws) d.set({ camera: { viewProjection: matrix } });
    frame.pass(screen, (pass) => {
      for (const d of draws) pass.draw(d);
    });
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => loop.stop()));
  return yield* Effect.never;
}) satisfies (...args: never) => Effect.Effect<never, NoWebGpu, Scope.Scope>;
