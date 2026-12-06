import { Array, Effect, Schema } from "effect";

/**
 * Decodes PNGs to exact 8-bit RGBA, as the client's `NativeImage.read` does (stb_image, RGBA).
 * Browsers' `createImageBitmap` may convert color spaces or premultiply alpha, which would change
 * pixels; this runs the same in a browser worker and in Bun. Non-interlaced only, as Mojang's are.
 */

export class PngError extends Schema.TaggedError<PngError, { readonly brand: unique symbol }>()("PngError", { message: Schema.String }) {}

export interface Image {
  readonly width: number;
  readonly height: number;
  /** One 0xAARRGGBB per pixel, row by row: the client's `NativeImage.getPixel`. */
  readonly pixels: Uint32Array;
}

const inflate = (data: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer(),
    catch: () => PngError.make({ message: "the image data does not inflate" }),
  }).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export const decode = Effect.fn("Png.decode")(function* (png: Uint8Array) {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) return yield* PngError.make({ message: "not a PNG" });
  let width = 0, height = 0, depth = 0, type = 0;
  let palette: Uint8Array = new Uint8Array();
  let transparency: Uint8Array | undefined;
  const idat: Array<Uint8Array> = [];
  for (let at = 8; at + 8 <= png.length;) {
    const length = view.getUint32(at);
    const kind = String.fromCharCode(png[at + 4], png[at + 5], png[at + 6], png[at + 7]);
    const body = png.subarray(at + 8, at + 8 + length);
    if (kind === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = body[8];
      type = body[9];
      if (body[12] !== 0) return yield* PngError.make({ message: "interlaced PNGs are not supported" });
    } else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") transparency = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    at += 12 + length;
  }
  const perPixel = channels[type];
  if (perPixel === undefined || ![1, 2, 4, 8, 16].includes(depth)) return yield* PngError.make({ message: `unsupported PNG type ${type} depth ${depth}` });
  const joined = new Uint8Array(Array.reduce(idat, 0, (sum, chunk) => sum + chunk.length));
  let offset = 0;
  for (const chunk of idat) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  const raw = yield* inflate(joined);

  const bitsPerPixel = perPixel * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const step = Math.max(1, bitsPerPixel >> 3);
  const rows = new Uint8Array(stride * height);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rows.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= step ? out[x - step] : 0;
      const up = previous[x];
      const corner = x >= step ? previous[x - step] : 0;
      const value = line[x];
      out[x] = (filter === 0 ? value : filter === 1 ? value + left : filter === 2 ? value + up : filter === 3 ? value + ((left + up) >> 1) : value + paeth(left, up, corner)) & 0xff;
    }
    previous = out;
  }

  // One sample of a channel at its own depth.
  const sample = (row: number, index: number): number => {
    const base = row * stride;
    if (depth === 8) return rows[base + index];
    if (depth === 16) return (rows[base + index * 2] << 8) | rows[base + index * 2 + 1];
    const bit = index * depth;
    return (rows[base + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  };
  // To 8 bits as stb_image does: high byte of 16-bit samples, low depths stretched (x 0xff, 0x55, 0x11).
  const eight = (value: number) => (depth === 16 ? value >> 8 : depth === 8 ? value : (value * 255) / ((1 << depth) - 1));
  // A tRNS key for gray or RGB: 16-bit values, one per channel.
  const key = (channel: number) => (transparency === undefined ? undefined : (transparency[channel * 2] << 8) | transparency[channel * 2 + 1]);

  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r: number, g: number, b: number, a = 255;
      if (type === 3) {
        const index = sample(y, x);
        r = palette[index * 3] ?? 0;
        g = palette[index * 3 + 1] ?? 0;
        b = palette[index * 3 + 2] ?? 0;
        a = transparency?.[index] ?? 255;
      } else if (type === 0 || type === 4) {
        const gray = sample(y, x * perPixel);
        r = g = b = eight(gray);
        if (type === 4) a = eight(sample(y, x * 2 + 1));
        else if (gray === key(0)) a = 0;
      } else {
        const red = sample(y, x * perPixel), green = sample(y, x * perPixel + 1), blue = sample(y, x * perPixel + 2);
        r = eight(red);
        g = eight(green);
        b = eight(blue);
        if (type === 6) a = eight(sample(y, x * 4 + 3));
        else if (red === key(0) && green === key(1) && blue === key(2)) a = 0;
      }
      pixels[y * width + x] = ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
    }
  }
  return { width, height, pixels } satisfies Image;
});
