import { prepareShader } from "@vgpu/wgsl/prepare";

/**
 * The client's `particle.vsh` and `particle.fsh` and its `PARTICLE` vertex format, which particles
 * (`Particles`) and rain and snow (`Weather`) are drawn with: positions relative to the eye, the
 * texture times the vertex color times the lightmap, cut below alpha 0.1, under fog.
 */

/** The client's `particle.vsh` and `particle.fsh`. */
export const shader = prepareShader(/* wgsl */ `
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
`, "particle.wgsl");

/** The client's `PARTICLE` format: position, texture coordinates, color (4 bytes), light (2 x u16). */
export const stride = 28;
export const layout: Array<GPUVertexBufferLayout> = [{
  arrayStride: stride,
  attributes: [
    { shaderLocation: 0, format: "float32x3", offset: 0 },
    { shaderLocation: 1, format: "float32x2", offset: 12 },
    { shaderLocation: 2, format: "unorm8x4", offset: 20 },
    { shaderLocation: 3, format: "uint16x2", offset: 24 },
  ],
}];

