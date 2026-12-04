// The browser draws a frame like the client: the test places blocks high in the air on the dev
// server, a real client in spectator mode takes a screenshot of them (the oracle bundle in
// `oracle/scene.ts`) and reports what it drew with, and headless Chrome draws the same frame with
// `@minekube/view` from the same JAR. Every pixel inside what the browser drew is compared with the
// client's; at the outline the client's pixel may be sky, so those are only counted.
// `.dev/view/scene-diff.png` shows client, browser and difference side by side. Run
// with `bun run test:e2e`; needs the dev server, Java 25 and Google Chrome.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Console, Effect, FileSystem, Path, Schedule } from "effect";
import { existsSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import type * as BlockState from "../src/BlockState.ts";
import * as Png from "../src/Png.ts";
import { client, daemon } from "./client.ts";
import { jar } from "./jar.ts";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

interface Placed {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly properties: BlockState.Properties;
}

/** High above the launcher world, clear of everything, one block apart. */
const placed: ReadonlyArray<Placed> = ([
  ["stone", {}],
  ["oak_planks", {}],
  ["oak_leaves", { persistent: "true" }],
  ["glass", {}],
  ["oak_stairs", { facing: "east" }],
  ["glowstone", {}],
  ["oak_log", { axis: "x" }],
  ["torch", {}],
] as ReadonlyArray<readonly [string, BlockState.Properties]>).map(([name, properties], index) => ({ x: index * 2 - 7, y: 300, z: 6, name, properties }));

const command = (block: Placed) => {
  const properties = Object.entries(block.properties).map(([key, value]) => `${key}=${value}`).join(",");
  return `setblock ${block.x} ${block.y} ${block.z} minecraft:${block.name}${properties === "" ? "" : `[${properties}]`}`;
};

/** A PNG of 0xAARRGGBB pixels, for people to look at. */
const encode = (width: number, height: number, pixels: Uint32Array) => {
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
      const pixel = pixels[y * width + x]!, at = y * (width * 4 + 1) + 1 + x * 4;
      raw.set([(pixel >>> 16) & 0xff, (pixel >>> 8) & 0xff, pixel & 0xff, pixel >>> 24], at);
    }
  }
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  return Buffer.concat(parts);
};

/** The client's screenshot and report of the scene. */
const clientFrame = Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* defaultServer;
  const properties = yield* readProperties(server);
  const target = { host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" };
  const send = (line: string) => rcon(target, line);
  const { directory, oracle, ready } = yield* client("Scene", "test/oracle/scene.ts");
  yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
  yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
  yield* send("list").pipe(Effect.filterOrFail((list) => list.includes("Scene")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
  const time = Number(/(\d+)/.exec(yield* send("time query daytime"))?.[1] ?? "1000");
  yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${time}`)));
  yield* send("gamemode spectator Scene");
  yield* send("tp Scene 0.5 299.4 0.5 0 12");
  yield* send("time set noon");
  yield* send("weather clear");
  yield* Effect.sleep("2 seconds");
  for (const block of placed) {
    yield* Effect.addFinalizer(() => Effect.ignore(send(`setblock ${block.x} ${block.y} ${block.z} minecraft:air`)));
    const reply = yield* send(command(block));
    if (!reply.includes("Changed")) return yield* Effect.die(new Error(`${command(block)}: ${reply}`));
  }
  yield* fs.writeFileString(path.join(oracle, "scene-request.json"), JSON.stringify({ blocks: placed.map(({ x, y, z }) => ({ x, y, z })) }));
  yield* ready("scene.json", "2 minutes");
  const report = JSON.parse(yield* fs.readFileString(path.join(oracle, "scene.json")));
  const screenshot = yield* Png.decode(yield* fs.readFile(path.join(directory, "screenshots/scene.png")));
  return { report, screenshot };
}));

/** The browser's frame of the same scene, on a transparent background. */
const browserFrame = (report: { readonly window: { readonly width: number; readonly height: number } }) =>
  Effect.gen(function* () {
    const build = yield* Effect.promise(() => Bun.build({ entrypoints: [`${import.meta.dir}/scene/page.ts`], target: "browser", format: "esm" }));
    if (!build.success) return yield* Effect.die(new Error(build.logs.join("\n")));
    const script = yield* Effect.promise(() => build.outputs[0]!.text());
    const file = Bun.file(jar);
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => Bun.serve({
        port: 0,
        fetch: (request) => {
          const url = new URL(request.url);
          if (url.pathname === "/") return new Response(`<!doctype html><html><body style="margin:0;background:transparent"><script type="module" src="/page.js"></script></body></html>`, { headers: { "content-type": "text/html" } });
          if (url.pathname === "/page.js") return new Response(script, { headers: { "content-type": "text/javascript" } });
          if (url.pathname === "/scene.json") return Response.json(report);
          const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
          if (range === null) return new Response(request.method === "HEAD" ? null : file, { headers: { "content-length": String(file.size) } });
          const start = Number(range[1]), end = Number(range[2]) + 1;
          return new Response(file.slice(start, end), { status: 206, headers: { "content-range": `bytes ${start}-${end - 1}/${file.size}` } });
        },
      })),
      (server) => Effect.sync(() => server.stop(true)),
    );
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ executablePath: chrome, headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] })),
      (browser) => Effect.promise(() => browser.close()),
    );
    const page = yield* Effect.promise(() => browser.newPage({ viewport: report.window, deviceScaleFactor: 1 }));
    yield* Effect.promise(() => page.goto(`http://127.0.0.1:${server.port}/`));
    yield* Effect.promise(() => page.waitForFunction(() => document.title !== "", undefined, { timeout: 60_000 }));
    const title = yield* Effect.promise(() => page.title());
    if (title !== "drawn") return yield* Effect.die(new Error(title));
    return yield* Png.decode(new Uint8Array(yield* Effect.promise(() => page.screenshot({ omitBackground: true }))));
  }).pipe(Effect.scoped);

test.skipIf(!existsSync(chrome))("the browser draws the client's frame of blocks in daylight", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { report, screenshot } = yield* clientFrame;
    yield* Console.log(`client environment: ${JSON.stringify({ lightmap: report.lightmap, fog: report.fog, shades: report.shades })}`);
    const ours = yield* browserFrame(report);
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);

    // Compare where the browser drew; the difference panel is black where equal, red where not.
    const { width, height } = ours;
    const drawn = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height && ours.pixels[y * width + x]! >>> 24 === 0xff;
    const side = new Uint32Array(width * 3 * height);
    let covered = 0, off = 0, total = 0, outline = 0, outlineOff = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const theirs = screenshot.pixels[y * width + x]!, mine = ours.pixels[y * width + x]!;
        side[y * width * 3 + x] = theirs;
        side[y * width * 3 + width + x] = mine;
        if (!drawn(x, y)) continue;
        const difference = Math.max(...[16, 8, 0].map((shift) => Math.abs(((theirs >>> shift) & 0xff) - ((mine >>> shift) & 0xff))));
        const shade = Math.min(255, difference * 8);
        side[y * width * 3 + width * 2 + x] = (0xff000000 | (shade << 16)) >>> 0;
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
    const out = `${import.meta.dir}/../../../.dev/view`;
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFile(`${out}/scene-diff.png`, encode(width * 3, height, side));
    yield* Console.log(`compared ${covered} pixels with the client: ${off} differ by more than 8 of 255, mean difference ${(total / Math.max(1, covered)).toFixed(2)}; ${outlineOff} of ${outline} outline pixels differ`);
    expect(covered).toBeGreaterThan(50_000);
    expect(off / covered).toBeLessThan(0.005);
    expect(total / covered).toBeLessThan(0.5);
  }).pipe(Effect.provide(daemon), Effect.provide(BunServices.layer))), 360_000);
