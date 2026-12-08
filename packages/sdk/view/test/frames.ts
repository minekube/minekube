import { Array, Effect } from "effect";
import { dual } from "effect/Function";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- whether tests skip is known when the module loads, before any Effect runs, and FileSystem.exists is asynchronous
import { existsSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import * as Png from "../src/Png.ts";
import { jar } from "./jar.ts";

/** Google Chrome, which draws with WebGPU headless; tests that need it skip without it. */
export const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const hasChrome = existsSync(chrome);

/** An image as `Png.decode` gives it: 0xAARRGGBB pixels, row by row. */
export interface Image {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint32Array;
}

/** A PNG of an image, for people to look at. */
export const encode = ({ width, height, pixels }: Image) => {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = pixels[y * width + x], at = y * (width * 4 + 1) + 1 + x * 4;
      raw.set([(pixel >>> 16) & 0xff, (pixel >>> 8) & 0xff, pixel & 0xff, pixel >>> 24], at);
    }
  }
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  return Buffer.concat(parts);
};

export interface Comparison {
  /** Pixels compared: drawn by the browser with all four neighbors drawn too. */
  readonly covered: number;
  /** Of those, how many differ by more than 8 of 255 in some channel. */
  readonly off: number;
  /** Mean of the largest channel difference over the covered pixels. */
  readonly mean: number;
  /** Pixels at the outline of what the browser drew, where the client's may be sky, and how many differ. */
  readonly outline: number;
  readonly outlineOff: number;
  /** Client, browser and difference (black where equal, red where not) side by side. */
  readonly sideBySide: Image;
}

/** Compares the browser's frame (transparent where it drew nothing) with the client's screenshot. */
export const compare: {
  (browser: Image): (client: Image) => Comparison;
  (client: Image, browser: Image): Comparison;
} = dual(2, (client: Image, browser: Image): Comparison => {
  const { width, height } = browser;
  const drawn = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && browser.pixels[y * width + x] >>> 24 === 0xff;
  const side = new Uint32Array(width * 3 * height);
  let covered = 0, off = 0, total = 0, outline = 0, outlineOff = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const theirs = client.pixels[y * width + x], mine = browser.pixels[y * width + x];
      side[y * width * 3 + x] = theirs;
      side[y * width * 3 + width + x] = mine;
      if (!drawn(x, y)) continue;
      const difference = Math.max(
        Math.abs(((theirs >>> 16) & 0xff) - ((mine >>> 16) & 0xff)),
        Math.abs(((theirs >>> 8) & 0xff) - ((mine >>> 8) & 0xff)),
        Math.abs((theirs & 0xff) - (mine & 0xff)),
      );
      side[y * width * 3 + width * 2 + x] = (0xff000000 | (Math.min(255, difference * 8) << 16)) >>> 0;
      if (!drawn(x - 1, y) || !drawn(x + 1, y) || !drawn(x, y - 1) || !drawn(x, y + 1)) {
        outline++;
        if (difference > 8) outlineOff++;
        continue;
      }
      covered++;
      total += difference;
      if (difference > 8) off++;
    }
  }
  return { covered, off, mean: total / Math.max(1, covered), outline, outlineOff, sideBySide: { width: width * 3, height, pixels: side } };
});

/**
 * The frame the browser page `entry` draws in headless Chrome at `window` size, on a transparent
 * background. The page is served with the local JAR (`/26.3.jar`) and `routes`; it
 * sets its title to "drawn" once its frame is on screen, or to the error.
 */
export interface Window {
  readonly width: number;
  readonly height: number;
}

export const browserFrame: {
  (window: Window, routes: Readonly<Record<string, () => Response>>): (entry: string) => Effect.Effect<Image, Png.PngError>;
  (entry: string, window: Window, routes: Readonly<Record<string, () => Response>>): Effect.Effect<Image, Png.PngError>;
} = dual(3, (entry: string, window: Window, routes: Readonly<Record<string, () => Response>>): Effect.Effect<Image, Png.PngError> =>
  Effect.gen(function* () {
    const build = yield* Effect.promise(() => Bun.build({ entrypoints: [entry], target: "browser", format: "esm" }));
    if (!build.success) return yield* Effect.die(new Error(Array.join(Array.map(build.logs, (log) => log.message), "\n")));
    const script = yield* Effect.promise(() => build.outputs[0].text());
    const file = Bun.file(jar);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({
        port: 0,
        fetch: (request) => {
          const url = new URL(request.url);
          if (url.pathname === "/") return new Response(`<!doctype html><html><body style="margin:0;background:transparent"><script type="module" src="/page.js"></script></body></html>`, { headers: { "content-type": "text/html" } });
          if (url.pathname === "/page.js") return new Response(script, { headers: { "content-type": "text/javascript" } });
          const route = routes[url.pathname];
          if (route !== undefined) return route();
          if (url.pathname === "/26.3.jar") return new Response(file);
          return new Response(null, { status: 404 });
        },
      })),
      (server) => Effect.promise(() => server.stop(true)),
    );
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ executablePath: chrome, headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] })),
      (browser) => Effect.promise(() => browser.close()),
    );
    const page = yield* Effect.promise(() => browser.newPage({ viewport: window, deviceScaleFactor: 1 }));
    yield* Effect.promise(() => page.goto(`http://127.0.0.1:${server.port}/`));
    yield* Effect.promise(() => page.waitForFunction(() => document.title !== "", undefined, { timeout: 120_000 }));
    const title = yield* Effect.promise(() => page.title());
    if (title !== "drawn") return yield* Effect.die(new Error(title));
    const screenshot = yield* Effect.promise(() => page.screenshot({ omitBackground: true }));
    return yield* Png.decode(new Uint8Array(screenshot));
  }).pipe(Effect.scoped));
