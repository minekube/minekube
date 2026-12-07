import { Array } from "effect";

// The colors a Minecraft map can show, on any platform: 61 base colors, each in four shades. A map pixel is the
// index of one, base * 4 + shade, and 0 is transparent. The values are Minecraft 26.3's (`MapColor` and
// `MapColor.Brightness`), so a picture comes out as close as maps allow.

/** The base colors as 0xRRGGBB, by their id; id 0 is none. */
const bases: ReadonlyArray<number> = [
  0, 8368696, 16247203, 13092807, 16711680, 10526975, 10987431, 31744, 16777215, 10791096, 9923917, 7368816, 4210943,
  9402184, 16776437, 14188339, 11685080, 6724056, 15066419, 8375321, 15892389, 5000268, 10066329, 5013401, 8339378,
  3361970, 6704179, 6717235, 10040115, 1644825, 16445005, 6085589, 4882687, 55610, 8476209, 7340544, 13742497,
  10441252, 9787244, 7367818, 12223780, 6780213, 10505550, 3746083, 8874850, 5725276, 8014168, 4996700, 4993571,
  5001770, 9321518, 2430480, 12398641, 9715553, 6035741, 1474182, 3837580, 5647422, 1356933, 6579300, 14200723,
  8365974,
];

/** The four shades, by their id: what each channel of a base color is multiplied by, over 255. */
const shades: ReadonlyArray<number> = [180, 220, 255, 135];

/** Every color a map pixel can be, as `[index, red, green, blue]`, transparent left out. */
const colors: ReadonlyArray<readonly [number, number, number, number]> = Array.flatMap(Array.drop(Array.map(bases, (rgb, id) => [rgb, id] as const), 1), ([rgb, id]) =>
  Array.map(shades, (shade, which) =>
    [id * 4 + which, Math.floor((((rgb >> 16) & 0xff) * shade) / 255), Math.floor((((rgb >> 8) & 0xff) * shade) / 255), Math.floor(((rgb & 0xff) * shade) / 255)] as const));

/** The map pixel closest to `argb` (0xAARRGGBB): transparent where it is mostly so, else the nearest color, weighted as the eye sees it. */
export const nearest = (argb: number): number => {
  if (((argb >>> 24) & 0xff) < 128) return 0;
  const red = (argb >> 16) & 0xff;
  const green = (argb >> 8) & 0xff;
  const blue = argb & 0xff;
  let best = 0;
  let distance = Number.POSITIVE_INFINITY;
  for (const [index, r, g, b] of colors) {
    // Redmean: a cheap distance that follows how the eye weighs red and blue by how red the colors are.
    const mean = (red + r) / 2;
    const d = (2 + mean / 256) * (red - r) ** 2 + 4 * (green - g) ** 2 + (2 + (255 - mean) / 256) * (blue - b) ** 2;
    if (d < distance) {
      distance = d;
      best = index;
    }
  }
  return best;
};

/** The color of map pixel `index` as 0xRRGGBB, for tests and previews; 0 for transparent or an index maps lack. */
export const rgbOf = (index: number): number => {
  const found = Array.findFirst(colors, ([at]) => at === index);
  return found._tag === "Some" ? (found.value[1] << 16) | (found.value[2] << 8) | found.value[3] : 0;
};

/** Map pixels for `argb`, row by row, remembering each color's nearest: a picture has few colors, and many pixels. */
export const quantize = (argb: ArrayLike<number>): Uint8Array => {
  const known = new Map<number, number>();
  const out = new Uint8Array(argb.length);
  for (let at = 0; at < argb.length; at++) {
    const pixel = argb[at] ?? 0;
    let index = known.get(pixel);
    if (index === undefined) {
      index = nearest(pixel);
      known.set(pixel, index);
    }
    out[at] = index;
  }
  return out;
};
