import { prepareShader } from "@vgpu/wgsl/prepare";
import { Array, Effect, Schema, type Scope } from "effect";
import { dual } from "effect/Function";
import { type Draw, draw, frameLoop, type Gpu, init, sampler, surface, texture, uniforms } from "vgpu";
import type * as Animation from "./Animation.ts";
import * as Atlas from "./Atlas.ts";
import * as Clouds from "./Clouds.ts";
import * as Entities from "./Entities.ts";
import * as Environment from "./Environment.ts";
import * as Mesh from "./Mesh.ts";
import * as Sky from "./Sky.ts";
import * as Particles from "./Particles.ts";
import * as Weather from "./Weather.ts";
import type * as Png from "./Png.ts";
import * as Sprite from "./Sprite.ts";
import * as World from "./World.ts";

/**
 * Draws meshes of baked blocks with WebGPU the way the client draws terrain, ported from its own
 * shaders in the JAR (`terrain.vsh`, `terrain.fsh`, `fog.glsl`, `sample_lightmap.glsl`,
 * `texture_sampling.glsl`): the atlas sampled linearly with mipmaps through `sampleNearest`, which
 * keeps texels sharp and smooths only their edges, the vertex color times the lightmap, cutout
 * faces discarded below alpha 0.5 and translucent ones blended and cut below 0.1, fog by distance,
 * back faces culled. Each mesh sits at a whole-block origin, taken relative to the block the eye is
 * in before anything becomes a float, like the client's `ChunkPosition` and `CameraBlockPos`, so
 * the world looks the same far from its center. Entities are drawn with a port of `entity.vsh` and
 * `entity.fsh`, the shader defines of each render type as pipeline constants. A free camera flies: click to look around, WASD to move, space and shift for
 * up and down, the wheel for speed. A fixed view uses the client's own matrices.
 */

export class NoWebGpu extends Schema.TaggedError<NoWebGpu, { readonly brand: unique symbol }>()("NoWebGpu", { message: Schema.String }) {}

const shader = prepareShader(/* wgsl */ `
struct Globals {
  projection: mat4x4f,
  viewRotation: mat4x4f,
  cameraBlock: vec3i,
  fogEnvironmentalStart: f32,
  cameraOffset: vec3f,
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

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f, @location(3) light: vec2u, @location(4) origin: vec3i) -> VertexOut {
  var out: VertexOut;
  let pos = vec3f(origin - globals.cameraBlock) + position - globals.cameraOffset;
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


/**
 * The client's `entity.vsh` and `entity.fsh` (with `light.glsl`): the two directional lights of
 * `Lighting`, per face front and back for render types without culling (`PER_FACE_LIGHTING`), the
 * overlay color mixed in (red when hurt), the lightmap at the vertex's light, cutout, fog. The
 * render type's layering transform scales the model-view matrix, as the client's does. With `text`
 * it is the client's `text.vsh` and `text.fsh` instead: glyph times color times lightmap, cut out
 * below an alpha of 0.1, without light or fog when seen through walls. With `shadow` it is
 * `rendertype_entity_shadow` (texture at clamped coordinates times color), with `plain`
 * `rendertype_leash` (color times lightmap, no texture). With `glint` the enchantment glint of
 * `GLINT` is added, at texture coordinates the texture matrix already moved. With `block` it is
 * `block.vsh` and `block.fsh`, which draw moving blocks: texture times color times lightmap, cutout.
 * With `lightning`, `beacon` or `portal` it is `rendertype_lightning` (color under fog, added),
 * `rendertype_beacon_beam` (texture times color, fogged by the depth in view) or
 * `rendertype_end_portal` (layers of the second texture at screen coordinates, turning with the
 * game time).
 */
const entityShader = prepareShader(/* wgsl */ `
struct Globals {
  projection: mat4x4f,
  viewRotation: mat4x4f,
  fogColor: vec4f,
  light0: vec3f,
  fogEnvironmentalStart: f32,
  light1: vec3f,
  fogEnvironmentalEnd: f32,
  fogRenderDistanceStart: f32,
  fogRenderDistanceEnd: f32,
  glintAlpha: f32,
  gameTime: f32,
}
struct Layer {
  transform: mat4x4f,
}
@group(0) @binding(0) var<uniform> globals: Globals;
@group(0) @binding(1) var<uniform> layer: Layer;
@group(0) @binding(2) var image: texture_2d<f32>;
@group(0) @binding(3) var imageSampler: sampler;
@group(0) @binding(4) var lightmap: texture_2d<f32>;
@group(0) @binding(5) var lightmapSampler: sampler;
@group(0) @binding(6) var glintImage: texture_2d<f32>;
@group(0) @binding(7) var glintSampler: sampler;
override cutout: f32 = -1.0;
override perFaceLighting: bool = false;
override cardinalLighting: bool = true;
override useOverlay: bool = true;
override emissive: bool = false;
override blended: bool = false;
override text: bool = false;
override grayscale: bool = false;
override seeThrough: bool = false;
override shadow: bool = false;
override plain: bool = false;
override glint: bool = false;
override block: bool = false;
override lightning: bool = false;
override beacon: bool = false;
override portalLayers: u32 = 0u;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) sphericalDistance: f32,
  @location(1) cylindricalDistance: f32,
  @location(2) back: vec4f,
  @location(3) front: vec4f,
  @location(4) light: vec4f,
  @location(5) overlay: vec4f,
  @location(6) uv: vec2f,
  @location(7) glintUv: vec2f,
  @location(8) screen: vec4f,
}

fn mixLight(light: vec2f, color: vec4f) -> vec4f {
  let value = max(vec2f(0.0), light);
  let accum = min(1.0, (value.x + value.y) * 0.6 + 0.4);
  return vec4f(color.rgb * accum, color.a);
}

@vertex fn vs_main(@location(0) position: vec3f, @location(1) uv: vec2f, @location(2) color: vec4f, @location(3) overlay: vec4f, @location(4) light: vec2u, @location(5) normal: vec4f, @location(6) glintUv: vec2f) -> VertexOut {
  var out: VertexOut;
  var clip = globals.projection * globals.viewRotation * layer.transform * vec4f(position, 1.0);
  // OpenGL depth (-w to w) to WebGPU depth (0 to w); reversed, as in the client: near is 1.
  clip.z = 0.5 * (clip.z + clip.w);
  // \`projection_from_position\`, before the depth moves.
  out.screen = vec4f(0.5 * (clip.x + clip.w), 0.5 * (clip.y + clip.w), 0.0, clip.w);
  out.position = clip;
  out.sphericalDistance = length(position);
  out.cylindricalDistance = max(length(position.xz), abs(position.y));
  let lit = vec2f(dot(globals.light0, normal.xyz), dot(globals.light1, normal.xyz));
  if (text || shadow || plain || block || lightning || beacon) {
    out.back = color;
    out.front = color;
  } else if (perFaceLighting) {
    out.back = mixLight(-lit, color);
    out.front = mixLight(lit, color);
  } else if (cardinalLighting) {
    out.back = mixLight(lit, color);
    out.front = out.back;
  } else {
    out.back = color;
    out.front = color;
  }
  let lightUv = clamp(vec2f(light) / 256.0 + 0.5 / 16.0, vec2f(0.5 / 16.0), vec2f(15.5 / 16.0));
  out.light = textureSampleLevel(lightmap, lightmapSampler, lightUv, 0.0);
  out.overlay = overlay;
  out.uv = uv;
  out.glintUv = glintUv;
  return out;
}

fn linearFog(distance: f32, start: f32, end: f32) -> f32 {
  if (distance <= start) { return 0.0; }
  if (distance >= end) { return 1.0; }
  return (distance - start) / (end - start);
}

const portalColors = array<vec3f, 16>(
  vec3f(0.022087, 0.098399, 0.110818), vec3f(0.011892, 0.095924, 0.089485), vec3f(0.027636, 0.101689, 0.100326), vec3f(0.046564, 0.109883, 0.114838),
  vec3f(0.064901, 0.117696, 0.097189), vec3f(0.063761, 0.086895, 0.123646), vec3f(0.084817, 0.111994, 0.166380), vec3f(0.097489, 0.154120, 0.091064),
  vec3f(0.106152, 0.131144, 0.195191), vec3f(0.097721, 0.110188, 0.187229), vec3f(0.133516, 0.138278, 0.148582), vec3f(0.070006, 0.243332, 0.235792),
  vec3f(0.196766, 0.142899, 0.214696), vec3f(0.047281, 0.315338, 0.321970), vec3f(0.204675, 0.390010, 0.302066), vec3f(0.080955, 0.314821, 0.661491),
);

// \`end_portal_layer\`: each layer scaled, turned and moving with the game time.
fn portalLayer(layer: f32) -> mat4x4f {
  let translate = mat4x4f(
    1.0, 0.0, 0.0, 17.0 / layer,
    0.0, 1.0, 0.0, (2.0 + layer / 1.5) * (globals.gameTime * 1.5),
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
  );
  let angle = radians((layer * layer * 4321.0 + layer * 9.0) * 2.0);
  let size = (4.5 - layer / 4.0) * 2.0;
  // \`mat4(scale * rotate)\` with \`mat2_rotate_z\`.
  let turned = mat2x2f(size, 0.0, 0.0, size) * mat2x2f(cos(angle), -sin(angle), sin(angle), cos(angle));
  let turn = mat4x4f(vec4f(turned[0], 0.0, 0.0), vec4f(turned[1], 0.0, 0.0), vec4f(0.0, 0.0, 1.0, 0.0), vec4f(0.0, 0.0, 0.0, 1.0));
  let scaleTranslate = mat4x4f(0.5, 0.0, 0.0, 0.25, 0.0, 0.5, 0.0, 0.25, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0);
  return turn * translate * scaleTranslate;
}

// \`textureProj\` with the client's screen coordinates: y up, where the texture's first row is v 0.
fn projected(image: texture_2d<f32>, at: vec4f) -> vec3f {
  return textureSampleLevel(image, imageSampler, at.xy / at.w, 0.0).rgb;
}

@fragment fn fs_main(in: VertexOut, @builtin(front_facing) facing: bool) -> @location(0) vec4f {
  var color = textureSample(image, imageSampler, select(in.uv, clamp(in.uv, vec2f(0.0), vec2f(1.0)), shadow));
  let fog = max(
    linearFog(in.sphericalDistance, globals.fogEnvironmentalStart, globals.fogEnvironmentalEnd),
    linearFog(in.cylindricalDistance, globals.fogRenderDistanceStart, globals.fogRenderDistanceEnd),
  );
  if (text) {
    if (grayscale) { color = color.rrrr; }
    color *= in.front;
    if (!seeThrough) { color *= in.light; }
    if (color.a < 0.1) { discard; }
    if (seeThrough) { return color; }
    return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), color.a);
  }
  if (portalLayers > 0u) {
    var portal = projected(image, in.screen) * portalColors[0];
    for (var at = 0u; at < portalLayers; at++) {
      portal += projected(glintImage, in.screen * portalLayer(f32(at + 1u))) * portalColors[at];
    }
    return vec4f(mix(portal, globals.fogColor.rgb, fog * globals.fogColor.a), 1.0);
  }
  if (beacon) {
    // Fogged by the depth in view (\`1 / gl_FragCoord.w\`), both ways.
    let depth = in.screen.w;
    let beamFog = max(linearFog(depth, globals.fogEnvironmentalStart, globals.fogEnvironmentalEnd), linearFog(depth, globals.fogRenderDistanceStart, globals.fogRenderDistanceEnd));
    color *= in.front;
    return vec4f(mix(color.rgb, globals.fogColor.rgb, beamFog * globals.fogColor.a), select(1.0, color.a, blended));
  }
  if (lightning) {
    // \`rendertype_lightning\`: the vertex color faded by the fog, added to what is behind.
    return in.front * (1.0 - fog);
  }
  if (block) {
    color *= in.front * in.light;
    if (color.a < cutout) { discard; }
    return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), select(1.0, color.a, blended));
  }
  if (shadow || plain) {
    color = select(color * in.front, in.front * in.light, plain);
    return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), select(1.0, color.a, blended));
  }
  if (color.a < cutout) { discard; }
  color *= select(in.back, in.front, facing);
  if (glint) { color.a = max(color.a, globals.glintAlpha); }
  if (useOverlay) { color = vec4f(mix(in.overlay.rgb, color.rgb, in.overlay.a), color.a); }
  if (!emissive) { color *= in.light; }
  if (glint) {
    let shine = globals.glintAlpha * textureSample(glintImage, glintSampler, in.glintUv);
    color = vec4f(color.rgb + shine.rgb * shine.rgb, color.a);
  }
  return vec4f(mix(color.rgb, globals.fogColor.rgb, fog * globals.fogColor.a), select(1.0, color.a, blended));
}
`, "entity.wgsl");

/** The client shaders the entity shader ports; render types with others are not drawn yet. */
const ported = new Set(["minecraft:core/entity", "minecraft:core/item", "minecraft:core/text", "minecraft:core/rendertype_entity_shadow", "minecraft:core/rendertype_leash", "minecraft:core/block", "minecraft:core/rendertype_lightning", "minecraft:core/rendertype_beacon_beam", "minecraft:core/rendertype_end_portal"]);
const unported = new Set<string>();
const drawable = (type: World.RenderType, warn: (message: string) => void) => {
  if (ported.has(type.shader)) return true;
  if (!unported.has(type.shader)) {
    unported.add(type.shader);
    warn(`Renderer: ${type.name} uses ${type.shader}, which is not ported yet; it is not drawn`);
  }
  return false;
};

/** WebGPU's name of a client `BlendFactor`, `BlendOp` or `CompareOp`. WebGPU has one blend constant, the color. */
const blendFactors: Readonly<Record<string, GPUBlendFactor>> = {
  ZERO: "zero", ONE: "one", SRC_COLOR: "src", ONE_MINUS_SRC_COLOR: "one-minus-src", DST_COLOR: "dst", ONE_MINUS_DST_COLOR: "one-minus-dst",
  SRC_ALPHA: "src-alpha", ONE_MINUS_SRC_ALPHA: "one-minus-src-alpha", DST_ALPHA: "dst-alpha", ONE_MINUS_DST_ALPHA: "one-minus-dst-alpha",
  SRC_ALPHA_SATURATE: "src-alpha-saturated", CONSTANT_COLOR: "constant", ONE_MINUS_CONSTANT_COLOR: "one-minus-constant",
  CONSTANT_ALPHA: "constant", ONE_MINUS_CONSTANT_ALPHA: "one-minus-constant",
};
const blendFactor = (name: string) => blendFactors[name] ?? "one";
const blendOperations: Readonly<Record<string, GPUBlendOperation>> = {
  ADD: "add", SUBTRACT: "subtract", REVERSE_SUBTRACT: "reverse-subtract", MIN: "min", MAX: "max",
};
const blendOperation = (name: string) => blendOperations[name] ?? "add";
const compare: Readonly<Record<string, GPUCompareFunction>> = {
  ALWAYS_PASS: "always", LESS_THAN: "less", LESS_THAN_OR_EQUAL: "less-equal", EQUAL: "equal", NOT_EQUAL: "not-equal",
  GREATER_THAN_OR_EQUAL: "greater-equal", GREATER_THAN: "greater", NEVER_PASS: "never",
};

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
export const cameraView: {
  (aspect: number): (camera: Camera) => View;
  (camera: Camera, aspect: number): View;
} = dual(2, (camera: Camera, aspect: number): View => {
  const near = 0.05;
  const f = 1 / Math.tan(radians(70) / 2);
  const projection = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 1, -1, 0, 0, 2 * near, 0];
  return { position: [camera.x, camera.y, camera.z], viewRotation: rotation(camera.yaw, camera.pitch), projection };
});

/** The client's view rotation for a yaw and pitch in degrees (`Camera.setRotation`), column-major. */
export const rotation: {
  (pitchDegrees: number): (yawDegrees: number) => ReadonlyArray<number>;
  (yawDegrees: number, pitchDegrees: number): ReadonlyArray<number>;
} = dual(2, (yawDegrees: number, pitchDegrees: number): ReadonlyArray<number> => {
  const yaw = radians(yawDegrees), pitch = radians(pitchDegrees);
  // Forward in Minecraft: yaw 0 is +z, positive pitch looks down.
  const forward = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)] as const;
  const right = [-Math.cos(yaw), 0, -Math.sin(yaw)] as const;
  const up = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ] as const;
  return [right[0], up[0], -forward[0], 0, right[1], up[1], -forward[1], 0, right[2], up[2], -forward[2], 0, 0, 0, 0, 1];
});

/**
 * Whether a section at `origin` may show in `view`: its box, a block larger each way, against the
 * left, right, bottom and top planes of the view (`Frustum`); near and far are left to depth and fog.
 */
export const frustum = (view: View) => {
  const p = view.projection, r = view.viewRotation;
  const m = Array.makeBy(16, () => 0);
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) m[column * 4 + row] += p[k * 4 + row] * r[column * 4 + k];
  const row = (index: number) => [m[index], m[4 + index], m[8 + index], m[12 + index]];
  const [x, y, w] = [row(0), row(1), row(3)];
  const planes = Array.map([[1, x], [-1, x], [1, y], [-1, y]] as const, ([sign, axis]) => Array.map(w, (value, at) => value + sign * axis[at]));
  return (origin: readonly [number, number, number], eye: readonly [number, number, number]) => {
    const min = Array.map([0, 1, 2], (axis) => origin[axis] - 1 - eye[axis]), max = Array.map(min, (value) => value + 18);
    return Array.every(planes, ([a, b, c, d]) => a * (a > 0 ? max[0] : min[0]) + b * (b > 0 ? max[1] : min[1]) + c * (c > 0 ? max[2] : min[2]) + d >= 0);
  };
};

const buffer = (gpu: Gpu, data: ArrayBuffer | ArrayBufferView<ArrayBuffer>, usage: number) => {
  const created = gpu.gpu.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 4) * 4), usage: usage | GPUBufferUsage.COPY_DST });
  if (data.byteLength > 0) gpu.gpu.queue.writeBuffer(created, 0, data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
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

/** A mesh to draw with its vertices relative to `origin`, a block position. */
export interface Placed {
  readonly origin: readonly [number, number, number];
  readonly layers: Mesh.Layers;
}

/**
 * What to draw and from where, read every frame: the meshes (the same object as long as one is
 * unchanged, since its GPU buffers are kept by identity), the environment, and the eye, a free
 * `Camera` the user flies or a `View` from the client.
 */
export interface Scene {
  readonly atlas: Atlas.Atlas;
  readonly meshes: () => Iterable<Placed>;
  readonly environment: () => Environment.Environment;
  readonly eye: Camera | (() => View);
  /** The entities to draw, relative to the eye at `eye`. */
  readonly entities?: (eye: readonly [number, number, number]) => ReadonlyArray<Entities.Batch>;
  /** Where the atlas's animated sprites are this frame; without it, each shows its first frame. */
  readonly animations?: () => ((sprite: Sprite.Contents) => Animation.Phase | undefined);
  /** The client's game time at this frame (`World.gameTicks`): clouds and weather move with it; without it there are none. */
  readonly ticks?: () => number | undefined;
  /** `clouds.png` (`Clouds.texture`), to draw clouds with. */
  readonly clouds?: Png.Image;
  /** `rain.png` and `snow.png` (`Weather.textures`), and the rain and snow to draw now. */
  readonly weather?: { readonly textures: { readonly rain: Png.Image; readonly snow: Png.Image }; readonly state: () => Weather.State };
  /**
   * The particles to draw (`Particles.make`), and how far through its tick a particle frame sent
   * at client time `since` is now: 0 to 1, 1 when the game is frozen.
   */
  readonly particles?: { readonly state: Particles.Particles; readonly partial: (since: number) => number };
  /** The celestial textures (`Sky.celestials`), to draw the sky with; without them there is none. */
  readonly celestials?: ReadonlyMap<string, Png.Image>;
  /** Clear to transparent instead of the fog color, to compare only the blocks. */
  readonly transparent?: boolean;
  /** Pixels per CSS pixel; defaults to the screen's, at most 2. */
  readonly dpr?: number;
}

const layerNames = ["SOLID", "CUTOUT", "TRANSLUCENT"] as const;

/** Draws `scene` on `canvas` until the Scope closes. */
export const run = Effect.fn("Renderer.run")(function* (canvas: HTMLCanvasElement, scene: Scene) {
  const { atlas, eye } = scene;
  if (navigator.gpu === undefined) return yield* NoWebGpu.make({ message: "This browser has no WebGPU." });
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const warn = (message: string) => runSync(Effect.logWarning(message));
  const gpu = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => init(), catch: (cause) => NoWebGpu.make({ message: String(cause) }) }),
    (gpu) => Effect.sync(() => gpu.dispose()),
  );
  const screen = surface(gpu, canvas, {
    depth: true,
    dpr: scene.dpr ?? [1, 2],
    alphaMode: scene.transparent === true ? "premultiplied" : "opaque",
    clearColor: [0, 0, 0, 0],
  });

  const atlasTexture = texture(gpu, {
    kind: "2d",
    size: [atlas.width, atlas.height],
    format: "rgba8unorm",
    usage: ["texture_binding", "copy_dst"],
    mipLevelCount: atlas.levels.length,
  });
  Array.forEach(atlas.levels, (pixels, level) => {
    const width = Math.max(1, atlas.width >> level), height = Math.max(1, atlas.height >> level);
    gpu.gpu.queue.writeTexture({ texture: atlasTexture.gpu, mipLevel: level }, pixels, { bytesPerRow: width * 4 }, [width, height]);
  });
  // Animated sprites, as `SpriteContents.AnimationState.drawToAtlas` draws them into every mip level:
  // the frame, or two mixed for interpolating ones, with the border `Atlas.stitch` draws.
  const mipLevels = atlas.levels.length - 1;
  const animated = Array.filter(atlas.sprites.values(), (sprite) => sprite.animation !== undefined);
  const chains = new Map<Sprite.Contents, ReadonlyArray<Png.Image>>();
  const showing = new Map<Sprite.Contents, string>();
  const animate = (sprite: Sprite.Contents, phase: Animation.Phase) => {
    const key = `${phase.frame} ${phase.next} ${phase.progress}`;
    if (showing.get(sprite) === key) return;
    showing.set(sprite, key);
    const region = Atlas.regionOf(atlas, sprite.id);
    let chain = chains.get(sprite);
    if (chain === undefined) chains.set(sprite, (chain = Sprite.mipmaps(sprite, mipLevels)));
    const [currentX, currentY] = Sprite.frameOrigin(sprite, phase.frame), [nextX, nextY] = Sprite.frameOrigin(sprite, phase.next);
    Array.forEach(chain, (image, level) => {
      const w = sprite.width >> level, h = sprite.height >> level, b = (1 << mipLevels) >> level;
      if (w === 0 || h === 0) return;
      const out = new Uint8Array((w + 2 * b) * (h + 2 * b) * 4);
      for (let row = -b; row < h + b; row++) {
        for (let column = -b; column < w + b; column++) {
          const sy = Math.min(h - 1, Math.max(0, row)), sx = Math.min(w - 1, Math.max(0, column));
          const a = image.pixels[((currentY >> level) + sy) * image.width + (currentX >> level) + sx];
          const c = image.pixels[((nextY >> level) + sy) * image.width + (nextX >> level) + sx];
          const at = ((row + b) * (w + 2 * b) + column + b) * 4;
          // `mix` in the shader, written to an 8-bit texture: rounded to the nearest step.
          const channel = (shift: number) => {
            const from = (a >>> shift) & 0xff, to = (c >>> shift) & 0xff;
            return phase.progress === 0 ? from : Math.round(from + (to - from) * phase.progress);
          };
          out[at] = channel(16);
          out[at + 1] = channel(8);
          out[at + 2] = channel(0);
          out[at + 3] = channel(24);
        }
      }
      gpu.gpu.queue.writeTexture(
        { texture: atlasTexture.gpu, mipLevel: level, origin: [(region.x >> level) - b, (region.y >> level) - b] },
        out,
        { bytesPerRow: (w + 2 * b) * 4 },
        [w + 2 * b, h + 2 * b],
      );
    });
  };
  // The client's chunk layer sampler: linear, linear between mip levels, clamped.
  const atlasSampler = sampler(gpu, { magFilter: "linear", minFilter: "linear", mipmapFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  const lightmapTexture = texture(gpu, { kind: "2d", size: [16, 16], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
  const lightmapSampler = sampler(gpu, { magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  const globals = uniforms(gpu, {
    projection: new Float32Array(16),
    viewRotation: new Float32Array(16),
    cameraBlock: new Int32Array(3),
    cameraOffset: new Float32Array(3),
    fogColor: new Float32Array(4),
    fogEnvironmentalStart: 0,
    fogEnvironmentalEnd: 0,
    fogRenderDistanceStart: 0,
    fogRenderDistanceEnd: 0,
    textureSize: new Float32Array([atlas.width, atlas.height]),
  });

  const entityGlobals = uniforms(gpu, {
    projection: new Float32Array(16),
    viewRotation: new Float32Array(16),
    fogColor: new Float32Array(4),
    light0: new Float32Array(3),
    light1: new Float32Array(3),
    fogEnvironmentalStart: 0,
    fogEnvironmentalEnd: 0,
    fogRenderDistanceStart: 0,
    fogRenderDistanceEnd: 0,
    glintAlpha: 0,
    gameTime: 0,
  });
  // Entity textures as the client samples them: nearest, no mipmaps.
  const imageSampler = sampler(gpu, { magFilter: "nearest", minFilter: "nearest", addressModeU: "repeat", addressModeV: "repeat" });
  // The glint textures blur (`"blur": true` in their .mcmeta) and repeat.
  const glintSampler = sampler(gpu, { magFilter: "linear", minFilter: "linear", addressModeU: "repeat", addressModeV: "repeat" });
  const entityLayout: ReadonlyArray<GPUVertexBufferLayout> = [{
    arrayStride: Entities.stride,
    attributes: [
      { shaderLocation: 0, format: "float32x3", offset: 0 },
      { shaderLocation: 1, format: "float32x2", offset: 12 },
      { shaderLocation: 2, format: "unorm8x4", offset: 20 },
      { shaderLocation: 3, format: "unorm8x4", offset: 24 },
      { shaderLocation: 4, format: "uint16x2", offset: 28 },
      { shaderLocation: 5, format: "snorm8x4", offset: 32 },
      { shaderLocation: 6, format: "float32x2", offset: 36 },
    ],
  }];
  /** One vertex buffer for every entity face of a frame, and indices for as many quads. */
  let entityBuffers: { readonly vertices: GPUBuffer; readonly indices: GPUBuffer } | undefined;
  let entityQuads = 0;
  const images = new Map<Png.Image, ReturnType<typeof texture>>();
  const layers = new Map<World.RenderType, ReturnType<typeof uniforms>>();
  const entityDraws = new Map<string, Draw>();
  const image = (pixels: Png.Image) => {
    let found = images.get(pixels);
    if (found === undefined) {
      found = texture(gpu, { kind: "2d", size: [pixels.width, pixels.height], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
      const rgba = new Uint8Array(pixels.pixels.length * 4);
      pixels.pixels.forEach((pixel, at) => rgba.set([(pixel >>> 16) & 0xff, (pixel >>> 8) & 0xff, pixel & 0xff, pixel >>> 24], at * 4));
      gpu.gpu.queue.writeTexture({ texture: found.gpu }, rgba, { bytesPerRow: pixels.width * 4 }, [pixels.width, pixels.height]);
      images.set(pixels, found);
    }
    return found;
  };
  const typeKeys = new WeakMap<World.RenderType, string>();
  const encodeRenderType = Schema.encodeEffect(Schema.fromJsonString(World.RenderType));
  const entityDraw = (batch: Entities.Batch, buffers: NonNullable<typeof entityBuffers>) => {
    let typeKey = typeKeys.get(batch.renderType);
    if (typeKey === undefined) typeKeys.set(batch.renderType, (typeKey = runSync(encodeRenderType(batch.renderType))));
    const key = `${typeKey} ${batch.texture}`;
    let found = entityDraws.get(key);
    if (found !== undefined) return found;
    const type = batch.renderType;
    let layer = layers.get(type);
    if (layer === undefined) layers.set(type, (layer = uniforms(gpu, { transform: new Float32Array(type.layering) })));
    const cutout = type.defines["ALPHA_CUTOUT"];
    const blend = type.blend === null ? undefined : {
      color: { src: blendFactor(type.blend.color[0]), dst: blendFactor(type.blend.color[1]), op: blendOperation(type.blend.color[2]) },
      alpha: { src: blendFactor(type.blend.alpha[0]), dst: blendFactor(type.blend.alpha[1]), op: blendOperation(type.blend.alpha[2]) },
    };
    found = draw(gpu, {
      shader: entityShader,
      label: type.name,
      geometry: { vertexBuffers: [buffers.vertices], vertexBufferLayouts: entityLayout, indexBuffer: buffers.indices, indexFormat: "uint32", indexCount: 6 },
      cull: type.cull ? "back" : "none",
      // The client's polygon offset (\`glPolygonOffset(scale, constant)\`), toward the eye in its reversed depth as in ours.
      depth: type.depthTest === null ? false : { compare: compare[type.depthTest] ?? "greater-equal", write: type.depthWrite, bias: Math.round(type.depthBias[1]), biasSlopeScale: type.depthBias[0] },
      constants: {
        cutout: cutout === undefined ? -1 : Number(cutout),
        perFaceLighting: type.flags.includes("PER_FACE_LIGHTING"),
        cardinalLighting: !type.flags.includes("NO_CARDINAL_LIGHTING"),
        useOverlay: !type.flags.includes("NO_OVERLAY"),
        emissive: type.flags.includes("EMISSIVE"),
        blended: blend !== undefined,
        text: type.shader === "minecraft:core/text",
        grayscale: type.flags.includes("IS_GRAYSCALE"),
        seeThrough: type.flags.includes("IS_SEE_THROUGH"),
        shadow: type.shader === "minecraft:core/rendertype_entity_shadow",
        plain: type.shader === "minecraft:core/rendertype_leash",
        glint: type.flags.includes("GLINT") && batch.glint !== undefined,
        block: type.shader === "minecraft:core/block",
        lightning: type.shader === "minecraft:core/rendertype_lightning",
        beacon: type.shader === "minecraft:core/rendertype_beacon_beam",
        portalLayers: type.shader === "minecraft:core/rendertype_end_portal" ? Number(type.defines["PORTAL_LAYERS"] ?? 15) : 0,
      },
      ...(blend === undefined ? {} : { blend }),
      // Without a glint the glint binding holds the texture: it is not sampled.
      set: { globals: entityGlobals, layer, image: image(batch.image), imageSampler, lightmap: lightmapTexture, lightmapSampler, glintImage: image(batch.glint ?? batch.image), glintSampler },
    });
    entityDraws.set(key, found);
    return found;
  };
  /** The batches' vertices in one buffer: where each starts, in vertices. */
  const uploadEntities = (batches: ReadonlyArray<Entities.Batch>) => {
    const quads = Array.reduce(batches, 0, (sum, batch) => sum + batch.quads);
    if (entityBuffers === undefined || quads > entityQuads) {
      entityQuads = Math.max(1024, 2 ** Math.ceil(Math.log2(Math.max(1, quads))));
      entityBuffers?.vertices.destroy();
      entityBuffers?.indices.destroy();
      const indices = new Uint32Array(entityQuads * 6);
      for (let quad = 0; quad < entityQuads; quad++) indices.set(Array.map([0, 1, 2, 0, 2, 3], (corner) => quad * 4 + corner), quad * 6);
      entityBuffers = {
        vertices: gpu.gpu.createBuffer({ size: entityQuads * 4 * Entities.stride, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }),
        indices: buffer(gpu, indices, GPUBufferUsage.INDEX),
      };
      // Draws hold the buffers they were made with.
      for (const d of entityDraws.values()) d.dispose();
      entityDraws.clear();
    }
    const starts: Array<number> = [];
    let vertex = 0;
    for (const batch of batches) {
      starts.push(vertex);
      if (batch.vertices.byteLength > 0) gpu.gpu.queue.writeBuffer(entityBuffers.vertices, vertex * Entities.stride, batch.vertices);
      vertex += batch.quads * 4;
    }
    return { starts, buffers: entityBuffers };
  };
  yield* Effect.addFinalizer(() => Effect.sync(() => {
    for (const d of entityDraws.values()) d.dispose();
    entityBuffers?.vertices.destroy();
    entityBuffers?.indices.destroy();
  }));

  const layout: ReadonlyArray<GPUVertexBufferLayout> = [
    {
      arrayStride: Mesh.stride,
      attributes: [
        { shaderLocation: 0, format: "float32x3", offset: 0 },
        { shaderLocation: 1, format: "float32x2", offset: 12 },
        { shaderLocation: 2, format: "unorm8x4", offset: 20 },
        { shaderLocation: 3, format: "uint16x2", offset: 24 },
      ],
    },
    { arrayStride: 12, stepMode: "instance", attributes: [{ shaderLocation: 4, format: "sint32x3", offset: 0 }] },
  ];

  /** The GPU side of a placed mesh: a draw per layer that has quads, and the buffers they use. */
  interface Uploaded {
    readonly draws: Partial<Record<(typeof layerNames)[number], Draw>>;
    readonly buffers: ReadonlyArray<GPUBuffer>;
    /** The translucent quads' indices, sorted again when the eye moves to another block. */
    readonly translucent?: { readonly mesh: Mesh.Mesh; readonly indices: GPUBuffer; sortedFor: string };
  }
  const upload = (placed: Placed): Uploaded => {
    const origin = buffer(gpu, new Int32Array(placed.origin), GPUBufferUsage.VERTEX);
    const buffers = [origin];
    const draws: Uploaded["draws"] = {};
    let translucent: Uploaded["translucent"];
    for (const name of layerNames) {
      const mesh = placed.layers[name];
      if (mesh.quads === 0) continue;
      const vertices = buffer(gpu, mesh.vertices, GPUBufferUsage.VERTEX);
      const indices = buffer(gpu, mesh.indices, GPUBufferUsage.INDEX);
      buffers.push(vertices, indices);
      if (name === "TRANSLUCENT") translucent = { mesh, indices, sortedFor: "" };
      draws[name] = draw(gpu, {
        shader,
        label: name,
        geometry: {
          vertexBuffers: [vertices, origin],
          vertexBufferLayouts: layout,
          indexBuffer: indices,
          indexFormat: "uint32",
          indexCount: mesh.indices.length,
          instanceCount: 1,
        },
        cull: "back",
        depth: { compare: "greater-equal" },
        constants: { cutout: name === "SOLID" ? 0 : name === "CUTOUT" ? 0.5 : 0.1, blended: name === "TRANSLUCENT" },
        ...(name === "TRANSLUCENT" ? { blend: "alpha" as const } : {}),
        set: { globals, atlas: atlasTexture, atlasSampler, lightmap: lightmapTexture, lightmapSampler },
      });
    }
    return { draws, buffers, ...(translucent === undefined ? {} : { translucent }) };
  };
  const release = (uploaded: Uploaded) => {
    for (const name of layerNames) uploaded.draws[name]?.dispose();
    for (const b of uploaded.buffers) b.destroy();
  };
  const uploaded = new Map<Placed, Uploaded>();
  yield* Effect.addFinalizer(() => Effect.sync(() => uploaded.forEach(release)));

  const sky = scene.celestials === undefined ? undefined : Sky.make(gpu, scene.celestials);
  const clouds = scene.clouds === undefined ? undefined : Clouds.make(gpu, scene.clouds);
  const weather = scene.weather === undefined ? undefined : Weather.make(gpu, scene.weather.textures, lightmapTexture, lightmapSampler);
  const particles = scene.particles === undefined ? undefined : Particles.renderer(gpu, lightmapTexture, lightmapSampler);
  const fly = typeof eye === "function" ? undefined : yield* controls(canvas, eye);
  let last = performance.now();
  let environment: Environment.Environment | undefined;
  const loop = frameLoop(gpu, (frame) => {
    const now = performance.now();
    fly?.step(Math.min(0.1, (now - last) / 1000));
    last = now;
    const view = typeof eye === "function" ? eye() : cameraView(eye, canvas.width / Math.max(1, canvas.height));

    const phases = scene.animations?.();
    if (phases !== undefined) {
      for (const sprite of animated) {
        const phase = phases(sprite);
        if (phase !== undefined) animate(sprite, phase);
      }
    }

    const current = scene.environment();
    if (current !== environment) {
      environment = current;
      gpu.gpu.queue.writeTexture({ texture: lightmapTexture.gpu }, Environment.lightmap(current.lightmap), { bytesPerRow: 64 }, [16, 16]);
    }
    const fog = current.fog;
    const block = Array.map(view.position, (value) => Math.floor(value));
    globals.set({
      projection: new Float32Array(view.projection),
      viewRotation: new Float32Array(view.viewRotation),
      cameraBlock: new Int32Array(block),
      cameraOffset: new Float32Array(Array.map(view.position, (value, axis) => value - block[axis])),
      fogColor: new Float32Array(fog.color),
      fogEnvironmentalStart: fog.environmentalStart,
      fogEnvironmentalEnd: fog.environmentalEnd,
      fogRenderDistanceStart: fog.renderDistanceStart,
      fogRenderDistanceEnd: fog.renderDistanceEnd,
    });
    const ticks = scene.ticks?.();
    entityGlobals.set({
      projection: new Float32Array(view.projection),
      viewRotation: new Float32Array(view.viewRotation),
      fogColor: new Float32Array(fog.color),
      light0: new Float32Array(current.lights.light0),
      light1: new Float32Array(current.lights.light1),
      fogEnvironmentalStart: fog.environmentalStart,
      fogEnvironmentalEnd: fog.environmentalEnd,
      fogRenderDistanceStart: fog.renderDistanceStart,
      fogRenderDistanceEnd: fog.renderDistanceEnd,
      glintAlpha: current.globals.glintAlpha,
      // \`GlobalSettingsUniform\`: the day's share of the game time.
      gameTime: ((ticks ?? 0) % 24000) / 24000,
    });
    const submitted = scene.entities?.(view.position);
    const batches = submitted === undefined ? [] : Array.filter(submitted, (batch) => batch.quads > 0 && drawable(batch.renderType, warn));
    const { starts, buffers: entityBuffersNow } = uploadEntities(batches);
    const entityPass = Array.map(batches, (batch, index) => ({ batch, draw: entityDraw(batch, entityBuffersNow), start: starts[index] }));
    // Blended entities after everything else, the farthest first, as the client sorts them.
    const opaqueEntities = Array.filter(entityPass, ({ batch }) => batch.renderType.blend === null);
    const blendedEntities = Array.filter(entityPass, ({ batch }) => batch.renderType.blend !== null).sort((a, b) => b.batch.distance - a.batch.distance);

    // Upload what is new, let go of what is gone.
    const seen = new Set<Placed>();
    for (const placed of scene.meshes()) {
      seen.add(placed);
      if (!uploaded.has(placed)) uploaded.set(placed, upload(placed));
    }
    for (const [placed, gone] of uploaded) {
      if (seen.has(placed)) continue;
      release(gone);
      uploaded.delete(placed);
    }
    // Translucent faces last, the farthest mesh first, so nearer ones blend over them.
    const distance = (placed: Placed) => Array.reduce(placed.origin, 0, (sum, value, axis) => sum + (value + 8 - view.position[axis]) ** 2);
    const translucent = Array.filter(uploaded, ([, { draws }]) => draws.TRANSLUCENT !== undefined).sort(([a], [b]) => distance(b) - distance(a));
    // Within a mesh too, as `LevelRenderer.scheduleTranslucentSectionResort` has the client sort again.
    const eyeBlock = `${block[0]} ${block[1]} ${block[2]}`;
    for (const [placed, { translucent: sortable }] of translucent) {
      if (sortable === undefined || sortable.sortedFor === eyeBlock) continue;
      sortable.sortedFor = eyeBlock;
      const relative: readonly [number, number, number] = [view.position[0] - placed.origin[0], view.position[1] - placed.origin[1], view.position[2] - placed.origin[2]];
      const indices = Mesh.sorted(sortable.mesh, relative);
      gpu.gpu.queue.writeBuffer(sortable.indices, 0, indices.buffer, indices.byteOffset, indices.byteLength);
    }
    // Sections outside the view are not drawn, as the client culls them with its frustum.
    const inView = frustum(view);
    const shown = Array.filter(uploaded, ([placed]) => inView(placed.origin, view.position));
    const shownTranslucent = Array.filter(translucent, ([placed]) => inView(placed.origin, view.position));
    const clear = scene.transparent === true ? ([0, 0, 0, 0] as const) : ([fog.color[0], fog.color[1], fog.color[2], 1] as const);
    const skyDraws = sky?.draws(current.sky, fog, view.projection, view.viewRotation) ?? [];
    const cloudsDraw = ticks === undefined ? undefined : clouds?.draw(current.clouds, fog, view, ticks);
    const weatherDraws = ticks === undefined || scene.weather === undefined ? [] : (weather?.draws(scene.weather.state(), fog, view, ticks) ?? []);
    const particleDraws = scene.particles === undefined || particles === undefined
      ? undefined
      : particles.draws(scene.particles.state.build(view.position, view.viewRotation, scene.particles.partial), fog, view);
    frame.pass({ target: screen, clear, clearDepth: 0 }, (pass) => {
      for (const d of skyDraws) pass.draw(d);
      for (const [, { draws }] of shown) if (draws.SOLID !== undefined) pass.draw(draws.SOLID);
      for (const [, { draws }] of shown) if (draws.CUTOUT !== undefined) pass.draw(draws.CUTOUT);
      for (const { batch, draw: d, start } of opaqueEntities) pass.draw(d, { indices: batch.quads * 6, baseVertex: start });
      // Submitted after the entities, as `LevelRenderer.submitFeatures`.
      if (particleDraws?.opaque !== undefined) pass.draw(particleDraws.opaque.draw, { indices: particleDraws.opaque.count * 6 });
      for (const [, { draws }] of shownTranslucent) if (draws.TRANSLUCENT !== undefined) pass.draw(draws.TRANSLUCENT);
      for (const { batch, draw: d, start } of blendedEntities) pass.draw(d, { indices: batch.quads * 6, baseVertex: start });
      if (particleDraws?.translucent !== undefined) pass.draw(particleDraws.translucent.draw, { firstIndex: particleDraws.translucent.first * 6, indices: particleDraws.translucent.count * 6 });
      // After everything translucent, as `executeClassicTransparency`.
      if (cloudsDraw !== undefined) pass.draw(cloudsDraw);
      for (const { draw: d, first, count } of weatherDraws) pass.draw(d, { firstIndex: first * 6, indices: count * 6 });
    });
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => loop.stop()));
  return yield* Effect.never;
}) satisfies (...args: never) => Effect.Effect<never, NoWebGpu, Scope.Scope>;
