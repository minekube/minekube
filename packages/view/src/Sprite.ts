import { Array, Schema, String } from "effect";
import { dual } from "effect/Function";
import type { Image } from "./Png.ts";

/**
 * A texture of the block atlas as the client prepares it (`SpriteContents`, `MipmapGenerator`,
 * `TextureUtil`, `ARGB`): its frame size and animation, its transparency, the render layer of a face
 * that shows part of it, and its mip levels. Mip levels follow the client's float steps and sRGB
 * tables, so they match pixel for pixel.
 */

export const MipmapStrategy = Schema.Literals(["auto", "mean", "cutout", "strict_cutout", "dark_cutout"]);
export type MipmapStrategy = typeof MipmapStrategy.Type;

/** A texture's `.mcmeta`, as far as sprites read it. */
export const Mcmeta = Schema.Struct({
  animation: Schema.optionalKey(Schema.Struct({
    frametime: Schema.optionalKey(Schema.Finite),
    interpolate: Schema.optionalKey(Schema.Boolean),
    frames: Schema.optionalKey(Schema.Array(Schema.Union([Schema.Finite, Schema.Struct({ index: Schema.Finite, time: Schema.optionalKey(Schema.Finite) })]))),
    width: Schema.optionalKey(Schema.Finite),
    height: Schema.optionalKey(Schema.Finite),
  })),
  texture: Schema.optionalKey(Schema.Struct({
    mipmap_strategy: Schema.optionalKey(MipmapStrategy),
    alpha_cutoff_bias: Schema.optionalKey(Schema.Finite),
  })),
});
export type Mcmeta = typeof Mcmeta.Type;
/** `ChunkSectionLayer`. */
export const Layer = Schema.Literals(["SOLID", "CUTOUT", "TRANSLUCENT"]);
export type Layer = typeof Layer.Type;

export interface Transparency {
  /** Some pixel has alpha 0. */
  readonly transparent: boolean;
  /** Some pixel has alpha between 0 and 255. */
  readonly translucent: boolean;
}

export interface Frame {
  readonly index: number;
  /** In ticks. */
  readonly time: number;
}

export interface Animation {
  readonly frames: ReadonlyArray<Frame>;
  /** Frames per row of the image. */
  readonly columns: number;
  readonly interpolate: boolean;
}

export interface Contents {
  readonly id: string;
  /** The whole image, every frame. */
  readonly image: Image;
  /** One frame. */
  readonly width: number;
  readonly height: number;
  readonly animation: Animation | undefined;
  readonly transparency: Transparency;
  readonly mipmapStrategy: MipmapStrategy;
  readonly alphaCutoffBias: number;
}

/** A sprite with frames to step through. */
export interface Animated extends Contents {
  readonly animation: Animation;
}
export const isAnimated = (sprite: Contents): sprite is Animated => sprite.animation !== undefined;

const f = Math.fround;
const alpha = (color: number) => color >>> 24;
const argb = (a: number, rgb: number) => ((a << 24) | (rgb & 0xffffff)) >>> 0;

/** `NativeImage.computeTransparency` over [x0, x1) x [y0, y1). */
const transparencyOf = (image: Image, x0: number, y0: number, x1: number, y1: number): Transparency => {
  let transparent = false, translucent = false;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const a = alpha(image.pixels[y * image.width + x]);
      if (a === 0) transparent = true;
      else if (a !== 255) translucent = true;
    }
  }
  return { transparent, translucent };
};

/** The sprite's contents from its decoded image and `.mcmeta` (`SpriteContents`, `AnimationMetadataSection`). */
export const contents: {
  (image: Image, mcmeta: Mcmeta | undefined): (id: string) => Contents;
  (id: string, image: Image, mcmeta: Mcmeta | undefined): Contents;
} = dual(3, (id: string, image: Image, mcmeta: Mcmeta | undefined): Contents => {
  const meta = mcmeta?.animation;
  const [width, height] = meta === undefined ? [image.width, image.height]
    : meta.width !== undefined ? [meta.width, meta.height ?? image.height]
    : meta.height !== undefined ? [image.width, meta.height]
    : [Math.min(image.width, image.height), Math.min(image.width, image.height)];
  let animation: Animation | undefined;
  if (meta !== undefined) {
    const columns = Math.floor(image.width / width);
    const total = columns * Math.floor(image.height / height);
    const time = meta.frametime ?? 1;
    const frames = meta.frames === undefined
      ? Array.map(Array.range(0, total - 1), (index) => ({ index, time }))
      : Array.filter(
        Array.map(meta.frames, (frame) => (typeof frame === "number" ? { index: frame, time } : { index: frame.index, time: frame.time ?? time })),
        (frame) => frame.time > 0 && frame.index >= 0 && frame.index < total,
      );
    if (frames.length > 1) animation = { frames, columns, interpolate: meta.interpolate === true };
  }
  return {
    id,
    image,
    width,
    height,
    animation,
    transparency: transparencyOf(image, 0, 0, image.width, image.height),
    mipmapStrategy: mcmeta?.texture?.mipmap_strategy ?? "auto",
    alphaCutoffBias: mcmeta?.texture?.alpha_cutoff_bias ?? 0,
  };
});

/** Where frame `index` starts in the image. */
export const frameOrigin: {
  (index: number): (sprite: Contents) => readonly [number, number];
  (sprite: Contents, index: number): readonly [number, number];
} = dual(2, (sprite: Contents, index: number): readonly [number, number] => {
  const columns = sprite.animation?.columns ?? 1;
  return [(index % columns) * sprite.width, Math.floor(index / columns) * sprite.height];
});

/** The transparency of the part of the sprite a face shows, in every frame it can show (`SpriteContents.computeTransparency`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- once per quad in `Mesh.build`, where dual's dispatch is not wanted
export const regionTransparency = (sprite: Contents, rect: readonly [number, number, number, number]): Transparency => {
  const { transparency } = sprite;
  if (!transparency.transparent && !transparency.translucent) return transparency;
  const u0 = f(rect[0]), v0 = f(rect[1]), u1 = f(rect[2]), v1 = f(rect[3]);
  if (u0 === 0 && v0 === 0 && u1 === 1 && v1 === 1) return transparency;
  const x0 = Math.floor(f(u0 * sprite.width)), y0 = Math.floor(f(v0 * sprite.height));
  const x1 = Math.ceil(f(u1 * sprite.width)), y1 = Math.ceil(f(v1 * sprite.height));
  const frames = sprite.animation === undefined ? [0] : [...new Set(Array.map(sprite.animation.frames, (frame) => frame.index))];
  let result: Transparency = { transparent: false, translucent: false };
  for (const frame of frames) {
    const [fx, fy] = sprite.animation === undefined ? [0, 0] : frameOrigin(sprite, frame);
    const part = transparencyOf(sprite.image, fx + x0, fy + y0, fx + x1, fy + y1);
    result = { transparent: result.transparent || part.transparent, translucent: result.translucent || part.translucent };
  }
  return result;
};

/** The section layer of a face (`FaceBakery.computeMaterialTransparency`, `ChunkSectionLayer.byTransparency`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- once per quad in `Mesh.build`, where dual's dispatch is not wanted
export const layer = (sprite: Contents, rect: readonly [number, number, number, number], forceTranslucent: boolean): Layer => {
  if (forceTranslucent) return "TRANSLUCENT";
  const transparency = regionTransparency(sprite, rect);
  return transparency.translucent ? "TRANSLUCENT" : transparency.transparent ? "CUTOUT" : "SOLID";
};

// ARGB's sRGB tables, computed as the client computes them.
const roundFloat = (value: number) => Math.floor(value + 0.5);
const srgbToLinear = Uint16Array.from({ length: 256 }, (_, i) => {
  const x = f(i / 255);
  const linear = x >= f(0.04045) ? f(Math.pow((x + 0.055) / 1.055, 2.4)) : f(x / f(12.92));
  return roundFloat(f(linear * 1023));
});
const linearToSrgb = Uint8Array.from({ length: 1024 }, (_, i) => {
  const x = f(i / 1023);
  const srgb = x >= f(0.0031308) ? f(1.055 * Math.pow(x, 0.4166666666666667) - 0.055) : f(f(12.92) * x);
  return roundFloat(f(srgb * 255)) & 0xff;
});
const linearMean = (c1: number, c2: number, c3: number, c4: number) =>
  linearToSrgb[Math.trunc((srgbToLinear[c1] + srgbToLinear[c2] + srgbToLinear[c3] + srgbToLinear[c4]) / 4)];
const channel = (color: number, shift: number) => (color >>> shift) & 0xff;
const meanLinear = (a: number, b: number, c: number, d: number) =>
  (((Math.trunc((alpha(a) + alpha(b) + alpha(c) + alpha(d)) / 4) & 0xff) << 24)
    | (linearMean(channel(a, 16), channel(b, 16), channel(c, 16), channel(d, 16)) << 16)
    | (linearMean(channel(a, 8), channel(b, 8), channel(c, 8), channel(d, 8)) << 8)
    | linearMean(channel(a, 0), channel(b, 0), channel(c, 0), channel(d, 0))) >>> 0;
const darkenedAlphaBlend = (colors: ReadonlyArray<number>) => {
  let totalA = 0, totalR = 0, totalG = 0, totalB = 0;
  const linear = (color: number, shift: number) => f(srgbToLinear[channel(color, shift)] / 1023);
  for (const color of colors) {
    if (alpha(color) === 0) continue;
    totalA = f(totalA + linear(color, 24));
    totalR = f(totalR + linear(color, 16));
    totalG = f(totalG + linear(color, 8));
    totalB = f(totalB + linear(color, 0));
  }
  const srgb = (sum: number) => linearToSrgb[Math.floor(f(f(sum / 4) * 1023))];
  return ((srgb(totalA) << 24) | (srgb(totalR) << 16) | (srgb(totalG) << 8) | srgb(totalB)) >>> 0;
};

const toEight = (value: number) => Math.floor(f(value * 255));
const clamp = (value: number) => Math.min(Math.max(value, 0), 1);

/** `MipmapGenerator.alphaTestCoverage`. */
const coverage = (image: Image, reference: number, scale: number) => {
  const { width, height, pixels } = image;
  const a = (x: number, y: number) => clamp(f(f(alpha(pixels[y * width + x]) / 255) * scale));
  let total = 0;
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const a00 = a(x, y), a10 = a(x + 1, y), a01 = a(x, y + 1), a11 = a(x + 1, y + 1);
      let texel = 0;
      for (let sy = 0; sy < 4; sy++) {
        const fy = f(f(sy + 0.5) / 4);
        for (let sx = 0; sx < 4; sx++) {
          const fx = f(f(sx + 0.5) / 4);
          const value = f(f(f(f(f(a00 * f(1 - fx)) * f(1 - fy)) + f(f(a10 * fx) * f(1 - fy))) + f(f(a01 * f(1 - fx)) * fy)) + f(f(a11 * fx) * fy));
          if (value > reference) texel = f(texel + 1);
        }
      }
      total = f(total + f(texel / 16));
    }
  }
  return f(total / f((width - 1) * (height - 1)));
};

/** `MipmapGenerator.scaleAlphaToCoverage`, in place. */
const scaleAlphaToCoverage = (image: Image, desired: number, reference: number, bias: number) => {
  let min = 0, max = 4, scale = 1, best = 1, bestError = 3.4028234663852886e38;
  for (let i = 0; i < 5; i++) {
    const current = coverage(image, reference, scale);
    const error = Math.abs(f(current - desired));
    if (error < bestError) {
      bestError = error;
      best = scale;
    }
    if (current < desired) min = scale;
    else if (current > desired) max = scale;
    else break;
    scale = f(f(min + max) * 0.5);
  }
  for (let index = 0; index < image.pixels.length; index++) {
    const pixel = image.pixels[index];
    const value = clamp(f(f(f(f(alpha(pixel) / 255) * best) + bias) + f(0.025)));
    image.pixels[index] = argb(toEight(value), pixel);
  }
};

/** `TextureUtil.solidify`: transparent pixels take the color of the nearest opaque one, keeping alpha 0. */
const solidify = (image: Image) => {
  const { width, height, pixels } = image;
  const nearest = new Uint32Array(width * height);
  const distance = new Int32Array(width * height).fill(0x7fffffff);
  const queue: Array<number> = [];
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const at = x + y * width;
      if (alpha(pixels[at]) === 0) continue;
      distance[at] = 0;
      nearest[at] = pixels[at];
      queue.push(at);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head];
    const x = at % width, y = Math.floor(at / width);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, ny = y + dy;
      const next = nx + ny * width;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height || distance[next] <= distance[at] + 1) continue;
      distance[next] = distance[at] + 1;
      nearest[next] = nearest[at];
      queue.push(next);
    }
  }
  for (let at = 0; at < pixels.length; at++) if (alpha(pixels[at]) === 0) pixels[at] = argb(0, nearest[at]);
};

/** `TextureUtil.fillEmptyAreasWithDarkColor`. */
const fillEmptyAreasWithDarkColor = (image: Image) => {
  let darkest = -1, minBrightness = 0x7fffffff;
  for (let x = 0; x < image.width; x++) {
    for (let y = 0; y < image.height; y++) {
      const color = image.pixels[y * image.width + x];
      const brightness = channel(color, 16) + channel(color, 8) + channel(color, 0);
      if (alpha(color) === 0 || brightness >= minBrightness) continue;
      minBrightness = brightness;
      darkest = color;
    }
  }
  const dark = (shift: number) => Math.trunc((3 * channel(darkest >>> 0, shift)) / 4);
  const darkened = ((dark(16) << 16) | (dark(8) << 8) | dark(0)) >>> 0;
  for (let at = 0; at < image.pixels.length; at++) if (alpha(image.pixels[at]) === 0) image.pixels[at] = darkened;
};

/** The sprite's whole image and its `levels` smaller versions (`MipmapGenerator.generateMipLevels`). */
export const mipmaps: {
  (levels: number): (sprite: Contents) => ReadonlyArray<Image>;
  (sprite: Contents, levels: number): ReadonlyArray<Image>;
} = dual(2, (sprite: Contents, levels: number): ReadonlyArray<Image> => {
  const strategy = sprite.mipmapStrategy === "auto" ? (sprite.transparency.transparent ? "cutout" : "mean") : sprite.mipmapStrategy;
  const base: Image = { ...sprite.image, pixels: sprite.image.pixels.slice() };
  if (!String.startsWith(sprite.id, "item/")) {
    if (strategy === "cutout" || strategy === "strict_cutout") solidify(base);
    else if (strategy === "dark_cutout") fillEmptyAreasWithDarkColor(base);
  }
  const cutout = strategy === "cutout" || strategy === "strict_cutout" || strategy === "dark_cutout";
  const reference = strategy === "strict_cutout" ? f(0.3) : f(0.5);
  const original = cutout ? coverage(base, reference, 1) : 0;
  const result: Array<Image> = [base];
  for (let level = 1; level <= levels; level++) {
    const last = result[level - 1];
    const width = last.width >> 1, height = last.height >> 1;
    const pixels = new Uint32Array(width * height);
    const at = (x: number, y: number) => last.pixels[y * last.width + x];
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        const corners = [at(x * 2, y * 2), at(x * 2 + 1, y * 2), at(x * 2, y * 2 + 1), at(x * 2 + 1, y * 2 + 1)] as const;
        pixels[y * width + x] = strategy === "dark_cutout" ? darkenedAlphaBlend(corners) : meanLinear(...corners);
      }
    }
    const image = { width, height, pixels };
    if (cutout) scaleAlphaToCoverage(image, original, reference, sprite.alphaCutoffBias);
    result.push(image);
  }
  return result;
});
