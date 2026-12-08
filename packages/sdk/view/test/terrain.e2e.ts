// The browser draws the world like the client: a real client runs the camera bundle
// (`camera/camera.ts`) and the screenshot oracle (`oracle/scene.ts`) on the dev server, looks at a
// small build on the launcher world's grass in daylight without monsters, and takes a screenshot;
// headless Chrome builds the same world from the client's stream with `@minekube/view` (face
// masks, ambient occlusion, light, tints) and draws it with the client's camera. Pixels inside what the browser
// drew are compared; `.dev/view/terrain-diff.png` shows client, browser and difference side by
// side. Run with `bun run test:e2e`; needs the dev server, Java 25 and Google Chrome.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Console, Effect, FileSystem, Layer, Path, Schedule, Schema, String } from "effect";
import * as Png from "../src/Png.ts";
import { client, daemon } from "./client.ts";
import { browserFrame, compare, encode, hasChrome } from "./frames.ts";
import { Report } from "./scene/report.ts";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReport = Schema.decodeEffect(Schema.fromJsonString(Report));

/**
 * On the grass (y -61) south of spawn: a wall with an overhang, stairs, glass, light, a log, leaves;
 * in front of it fluids: a stone basin where water flows from one corner, past glass and a
 * waterlogged stair, a pool sunk into the grass, and lava.
 */
const build = [
  "fill 17 -60 22 22 -60 25 minecraft:stone",
  "fill 18 -60 23 21 -60 24 minecraft:air",
  "setblock 21 -60 24 minecraft:glass",
  "setblock 19 -60 24 minecraft:oak_stairs[facing=west,waterlogged=true]",
  "setblock 18 -60 23 minecraft:water",
  "fill 24 -61 23 25 -61 24 minecraft:water",
  "setblock 27 -61 24 minecraft:lava",
  "fill 20 -60 30 26 -58 30 minecraft:stone",
  "fill 20 -58 29 26 -58 29 minecraft:stone_slab[type=top]",
  "setblock 21 -60 28 minecraft:oak_stairs[facing=south]",
  "setblock 23 -60 28 minecraft:glass",
  "setblock 25 -60 28 minecraft:glowstone",
  "setblock 19 -60 27 minecraft:oak_log[axis=z]",
  "setblock 27 -60 27 minecraft:oak_leaves[persistent=true]",
  "setblock 24 -60 26 minecraft:cobblestone",
];

test.skipIf(!hasChrome)("the browser draws the client's world from its stream", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    const { directory, oracle, ready } = yield* client("Terrain", ["camera/camera.ts", "test/oracle/scene.ts"]);
    yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
    yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
    yield* send("list").pipe(Effect.filterOrFail((list) => String.includes(list, "Terrain")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    const day = yield* send("time query day");
    const time = Number(/is at (\d+)/.exec(day)?.[1] ?? "1000");
    yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${time}`)));
    yield* Effect.addFinalizer(() => Effect.ignore(send("fill 17 -60 22 28 -58 31 minecraft:air")));
    yield* Effect.addFinalizer(() => Effect.ignore(send("fill 24 -61 23 27 -61 24 minecraft:grass_block")));
    yield* Effect.addFinalizer(() => Effect.ignore(send("tick unfreeze")));
    // No monsters in the picture: the browser draws no entities yet.
    const was = yield* send("difficulty");
    const named = /The difficulty is (\w+)/.exec(was)?.[1];
    const difficulty = named === undefined ? "easy" : String.toLowerCase(named);
    yield* Effect.addFinalizer(() => Effect.ignore(send(`difficulty ${difficulty}`)));
    yield* send("difficulty peaceful");
    yield* send("gamemode spectator Terrain");
    yield* send("time set noon");
    yield* send("weather clear");
    for (const line of build) {
      const reply = yield* send(line);
      if (!/Changed|Successfully filled/.test(reply)) return yield* Effect.die(new Error(`${line}: ${reply}`));
    }
    yield* send("tp Terrain 22.5 -56.5 18.5 0 25");
    // Time for the water to spread, then still animated textures (water, lava) for the screenshot.
    yield* Effect.sleep("3 seconds");
    yield* send("tick freeze");
    yield* Effect.sleep("1 second");
    const request = yield* json({ blocks: [] });
    yield* fs.writeFileString(path.join(oracle, "scene-request.json"), request);
    yield* ready("scene.json", "2 minutes");
    yield* send("tick unfreeze");
    const reported = yield* fs.readFileString(path.join(oracle, "scene.json"));
    const report = yield* decodeReport(reported);
    const png = yield* fs.readFile(path.join(directory, "screenshots/scene.png"));
    const screenshot = yield* Png.decode(png);

    // The stream, once the camera sent every section in view: no new section for three seconds.
    const file = path.join(directory, "minekube/world/stream.ndjson");
    const sections = Effect.map(fs.readFileString(file), (text) => Array.filter(String.split(text, "\n"), (line) => String.startsWith(line, `{"_tag":"Section"`)).length);
    let last = -1;
    yield* Effect.gen(function* () {
      const now = yield* sections;
      const settled = now === last;
      last = now;
      if (!settled) return yield* Effect.fail("still sending");
    }).pipe(Effect.retry(Schedule.spaced("3 seconds")), Effect.timeout("2 minutes"));
    const stream = yield* fs.readFileString(file);
    yield* Console.log(`stream: ${(stream.length / 1e6).toFixed(1)} MB, ${last} sections`);

    // What the browser draws from, to look at again without a client.
    const out = `${import.meta.dir}/../../../../.dev/view`;
    yield* fs.makeDirectory(`${out}/terrain`, { recursive: true });
    yield* fs.writeFileString(`${out}/terrain/scene.json`, reported);
    yield* fs.writeFileString(`${out}/terrain/stream.ndjson`, stream);
    yield* fs.copyFile(path.join(directory, "screenshots/scene.png"), `${out}/terrain/client.png`);
    const ours = yield* browserFrame(`${import.meta.dir}/terrain/page.ts`, report.window, {
      "/scene.json": () => new Response(reported, { headers: { "content-type": "application/json" } }),
      "/stream.ndjson": () => new Response(stream),
    });
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);
    const { covered, off, mean, outline, outlineOff, sideBySide } = compare(screenshot, ours);
    yield* fs.writeFile(`${out}/terrain-diff.png`, encode(sideBySide));
    yield* Console.log(`compared ${covered} pixels with the client: ${off} differ by more than 8 of 255, mean difference ${mean.toFixed(2)}; ${outlineOff} of ${outline} outline pixels differ`);
    expect(covered).toBeGreaterThan(200_000);
    expect(off / covered).toBeLessThan(0.001);
    expect(mean).toBeLessThan(0.1);
  })).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 420_000);
