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
import { Array, Console, Effect, FileSystem, Layer, Path, Record, Schedule, Schema, String } from "effect";
import type * as BlockState from "../src/BlockState.ts";
import * as Png from "../src/Png.ts";
import { client, daemon } from "./client.ts";
import { browserFrame, compare, encode, hasChrome } from "./frames.ts";
import { Report } from "./scene/report.ts";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReport = Schema.decodeEffect(Schema.fromJsonString(Report));

interface Placed {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
  readonly properties: BlockState.Properties;
}

/** High above the launcher world, clear of everything, one block apart. */
const placed: ReadonlyArray<Placed> = Array.map([
  ["stone", {}],
  ["oak_planks", {}],
  ["oak_leaves", { persistent: "true" }],
  ["glass", {}],
  ["oak_stairs", { facing: "east" }],
  ["glowstone", {}],
  ["oak_log", { axis: "x" }],
  ["torch", {}],
] as ReadonlyArray<readonly [string, BlockState.Properties]>, ([name, properties], index) => ({ x: index * 2 - 7, y: 300, z: 6, name, properties }));

const command = (block: Placed) => {
  const properties = Array.join(Array.map(Record.toEntries(block.properties), ([key, value]) => `${key}=${value}`), ",");
  return `setblock ${block.x} ${block.y} ${block.z} minecraft:${block.name}${properties === "" ? "" : `[${properties}]`}`;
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
  yield* send("list").pipe(Effect.filterOrFail((list) => String.includes(list, "Scene")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
  const day = yield* send("time query day");
  const time = Number(/is at (\d+)/.exec(day)?.[1] ?? "1000");
  yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${time}`)));
  yield* send("gamemode spectator Scene");
  yield* send("tp Scene 0.5 299.4 0.5 0 12");
  yield* send("time set noon");
  yield* send("weather clear");
  yield* Effect.sleep("2 seconds");
  for (const block of placed) {
    yield* Effect.addFinalizer(() => Effect.ignore(send(`setblock ${block.x} ${block.y} ${block.z} minecraft:air`)));
    const reply = yield* send(command(block));
    if (!String.includes(reply, "Changed")) return yield* Effect.die(new Error(`${command(block)}: ${reply}`));
  }
  const request = yield* json({ blocks: Array.map(placed, ({ x, y, z }) => ({ x, y, z })) });
  yield* fs.writeFileString(path.join(oracle, "scene-request.json"), request);
  yield* ready("scene.json", "2 minutes");
  const reported = yield* fs.readFileString(path.join(oracle, "scene.json"));
  const report = yield* decodeReport(reported);
  const png = yield* fs.readFile(path.join(directory, "screenshots/scene.png"));
  const screenshot = yield* Png.decode(png);
  return { reported, report, screenshot };
}));

test.skipIf(!hasChrome)("the browser draws the client's frame of blocks in daylight", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { reported, report, screenshot } = yield* clientFrame;
    const environment = yield* json({ lightmap: report.lightmap, fog: report.fog, shades: report.shades });
    yield* Console.log(`client environment: ${environment}`);
    const ours = yield* browserFrame(`${import.meta.dir}/scene/page.ts`, report.window, { "/scene.json": () => new Response(reported, { headers: { "content-type": "application/json" } }) });
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);

    const { covered, off, mean, outline, outlineOff, sideBySide } = compare(screenshot, ours);
    const out = `${import.meta.dir}/../../../../.dev/view`;
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFile(`${out}/scene-diff.png`, encode(sideBySide));
    yield* Console.log(`compared ${covered} pixels with the client: ${off} differ by more than 8 of 255, mean difference ${mean.toFixed(2)}; ${outlineOff} of ${outline} outline pixels differ`);
    expect(covered).toBeGreaterThan(50_000);
    expect(off / covered).toBeLessThan(0.005);
    expect(mean).toBeLessThan(0.5);
  }).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 360_000);
