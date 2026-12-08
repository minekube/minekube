// The browser draws the sky like the client: a real client runs the camera bundle and the
// screenshot oracle (`oracle/scene.ts`) on the dev server and looks west over the launcher world at
// dusk, at the setting sun, its glow and the first stars; up at fancy clouds from below, and down at
// them from above; at rain, at snow in a patch of snowy plains, at particles of every atlas, at a
// lightning bolt, at the End's sky and its flash, and into the Nether; with ticks frozen. Headless
// Chrome draws the same frame from the client's stream (`terrain/page.ts`). Every pixel is
// compared; `.dev/view/<name>-diff.png` shows client, browser and difference side by side. Run with
// `bun run test:e2e`; needs the dev server, Java 25 and Google Chrome.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Console, type Duration, Effect, FileSystem, Layer, Path, Schedule, Schema, String } from "effect";
import * as Png from "../src/Png.ts";
import { client, daemon } from "./client.ts";
import { browserFrame, compare, encode, hasChrome } from "./frames.ts";
import { Report } from "./scene/report.ts";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReport = Schema.decodeEffect(Schema.fromJsonString(Report));

interface Shot {
  readonly name: string;
  /** Time of day. */
  readonly time: number;
  /** Where the client looks from: `x y z yaw pitch`, in `dimension` (the overworld when omitted). */
  readonly place: string;
  readonly dimension?: string;
  readonly clouds?: "OFF" | "FAST" | "FANCY";
  readonly weather?: "clear" | "rain";
  /** Commands before, and the commands that undo them. */
  readonly setup?: ReadonlyArray<string>;
  readonly undo?: ReadonlyArray<string>;
  /** How long the world goes on after the setup, before the moment and the freeze. */
  readonly settle?: Duration.Input;
  /** Commands right before the ticks freeze, for what lasts only a moment. */
  readonly moment?: ReadonlyArray<string>;
  /** The share of pixels that may differ, and the mean difference, when not 0.001 and 0.1. */
  readonly tolerance?: readonly [off: number, mean: number];
}

/** The client's screenshot of `shot`, and the browser's frame from its stream. */
const shoot = ({ name, time, place, clouds = "OFF", weather = "clear", setup = [], undo = [], moment = [], dimension = "minecraft:overworld", settle }: Shot) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    // The last shot's client gone from the server first, or the commands below may reach it.
    yield* send("list").pipe(Effect.filterOrFail((list) => !/\bSky\b/.test(list)), Effect.retry({ times: 60, schedule: Schedule.spaced("1 second") }));
    const { directory, oracle, ready } = yield* client("Sky", ["camera/camera.ts", "test/oracle/scene.ts"]);
    yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
    yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
    yield* send("list").pipe(Effect.filterOrFail((list) => /\bSky\b/.test(list)), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    // The clock of the dimension: the End has its own, which places its flashes.
    const clock = (line: string) => `execute in ${dimension} run time ${line}`;
    const now = yield* send(clock("query time"));
    const before = /is at (\d+)/.exec(now)?.[1];
    if (before !== undefined) yield* Effect.addFinalizer(() => Effect.ignore(send(clock(`set ${before}`))));
    yield* Effect.addFinalizer(() => Effect.ignore(send("tick unfreeze")));
    yield* Effect.addFinalizer(() => Effect.ignore(send("weather clear")));
    // In the order given, before the ticks run again.
    yield* Effect.addFinalizer(() => Effect.forEach(undo, (line) => Effect.ignore(send(line)), { concurrency: 1, discard: true }));
    for (const line of setup) yield* send(line);
    yield* send("gamemode spectator Sky");
    yield* send(`weather ${weather}`);
    yield* send(clock(`set ${time}`));
    const moved = yield* send(`execute in ${dimension} run tp Sky ${place}`);
    if (!String.startsWith(moved, "Teleported")) return yield* Effect.die(new Error(`tp Sky ${place} in ${dimension}: ${moved}`));
    // Rain sets in over five seconds.
    yield* Effect.sleep(settle ?? (weather === "clear" ? "3 seconds" : "8 seconds"));
    for (const line of moment) yield* send(line);
    // The client adds new particles as it ticks.
    if (moment.length > 0) yield* Effect.sleep("250 millis");
    yield* send("tick freeze");
    yield* Effect.sleep("1 second");
    const request = yield* json({ blocks: [], clouds });
    yield* fs.writeFileString(path.join(oracle, "scene-request.json"), request);
    yield* ready("scene.json", "2 minutes");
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
    const skyJson = yield* json(report.sky);
    const cloudsJson = yield* json(report.clouds);
    yield* Console.log(`${name}: sky ${skyJson}, clouds ${cloudsJson}`);
    for (const tag of ["Weather", "Particles"]) {
      const lines = Array.filter(String.split(stream, "\n"), (line) => String.startsWith(line, `{"_tag":"${tag}"`));
      yield* Console.log(`${name}: ${lines.length} ${tag} frames, ${Array.reduce(lines, 0, (sum, line) => sum + line.length)} characters`);
    }

    const out = `${import.meta.dir}/../../../../.dev/view`;
    yield* fs.makeDirectory(`${out}/${name}`, { recursive: true });
    yield* fs.writeFileString(`${out}/${name}/scene.json`, reported);
    yield* fs.writeFileString(`${out}/${name}/stream.ndjson`, stream);
    yield* fs.writeFile(`${out}/${name}/client.png`, encode(screenshot));
    const ours = yield* browserFrame(`${import.meta.dir}/terrain/page.ts`, report.window, {
      "/scene.json": () => new Response(reported, { headers: { "content-type": "application/json" } }),
      "/stream.ndjson": () => new Response(stream),
    });
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);
    const comparison = compare(screenshot, ours);
    yield* fs.writeFile(`${out}/${name}-diff.png`, encode(comparison.sideBySide));
    yield* Console.log(`${name}: compared ${comparison.covered} pixels with the client: ${comparison.off} differ by more than 8 of 255, mean difference ${comparison.mean.toFixed(2)}`);
    return { report, ...comparison };
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each shot is a run of its own, with a client and daemon of its own: its entry point
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))));

test.skipIf(!hasChrome)("the browser draws the client's sky at dusk from its stream", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { report, covered, off, mean } = yield* shoot({ name: "sky", time: 12700, place: "0.5 -50 0.5 90 -12" });
    expect(report.sky.sunriseColor[3]).toBeGreaterThan(0);
    expect(covered).toBeGreaterThan(1_000_000);
    expect(off / covered).toBeLessThan(0.001);
    expect(mean).toBeLessThan(0.1);
  })), 420_000);

test.skipIf(!hasChrome)("the browser draws the client's fancy clouds from below and above", () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const [name, place] of [["clouds-below", "0.5 150 0.5 30 -35"], ["clouds-above", "0.5 230 0.5 -60 40"]] as const) {
      const { report, covered, off, mean } = yield* shoot({ name, time: 6000, place, clouds: "FANCY" });
      expect(report.clouds.status).toBe("FANCY");
      expect(covered).toBeGreaterThan(1_000_000);
      expect(off / covered).toBeLessThan(0.001);
      expect(mean).toBeLessThan(0.1);
    }
  })), 840_000);

const snowy = "fillbiome 48 -64 48 79 -40 79";
for (const shot of [
  { name: "rain", time: 6000, place: "0.5 -58 0.5 20 10", weather: "rain" },
  // Flakes are single texels of a texture shifted by thousands of turns (the client's offsets grow
  // with the game time): where a texel's edge meets a pixel's center, the client's GPU and the
  // browser's round differently, a pixel here and there (0.1 to 0.15 % of the frame from run to run).
  { name: "snow", tolerance: [0.002, 0.2], time: 6000, place: "63.5 -58 63.5 20 10", weather: "rain", setup: [`${snowy} minecraft:snowy_plains`], undo: [`${snowy} minecraft:plains`, "fill 48 -61 48 79 -55 79 air replace minecraft:snow"] },
  {
    name: "particles",
    time: 6000,
    place: "0.5 -58 0.5 0 15",
    // Particles of each atlas, opaque and blended, tinted and not.
    moment: [
      `particle minecraft:flame -1.5 -58.5 6 0.4 0.4 0.4 0.01 30 force`,
      `particle minecraft:block{block_state:"minecraft:redstone_block"} 0.5 -58.5 6 0.4 0.4 0.4 0 30 force`,
      `particle minecraft:item{item:"minecraft:diamond"} 2.5 -58.5 6 0.4 0.4 0.4 0 20 force`,
      `particle minecraft:dust{color:[1.0,0.2,0.2],scale:2.0} -1.5 -57 6 0.4 0.3 0.4 0 30 force`,
      `particle minecraft:end_rod 0.5 -57 6 0.4 0.3 0.4 0.01 20 force`,
      `particle minecraft:heart 2.5 -57 6 0.4 0.3 0.4 0 10 force`,
      `particle minecraft:glow 0.5 -56 7 1 0.2 0.2 0 20 force`,
    ],
  },
  {
    name: "lightning",
    time: 13000,
    place: "0.5 -58 0.5 0 -10",
    weather: "rain",
    // The bolt, and the sky and the light as it flashes.
    moment: ["summon minecraft:lightning_bolt 0.5 -60 14"],
    undo: ["fill -8 -61 6 9 -57 22 air replace minecraft:fire"],
  },
  // At the height of the End flash of clock time 6000 to 6599, looking at it, away from the dragon's fog.
  { name: "end", time: 6199, place: "600.5 80 0.5 -158.7 -31", dimension: "minecraft:the_end" },
  { name: "nether", time: 6000, place: "0.5 100 0.5 30 10", dimension: "minecraft:the_nether" },
  {
    name: "blocks",
    time: 6000,
    place: "25 -57.5 0.5 0 20",
    // A beacon's beam (it lights up within 80 ticks), the End portal and gateway, glowing sign text,
    // and an enchanted compass and clock, whose glint the client places by their shape.
    settle: "6 seconds",
    setup: [
      "fill 19 -61 5 21 -61 7 minecraft:iron_block",
      "setblock 20 -60 6 minecraft:beacon",
      "setblock 23 -61 6 minecraft:end_portal",
      "setblock 25 -60 7 minecraft:end_gateway",
      'setblock 27 -60 6 minecraft:oak_sign[rotation=8]{front_text:{has_glowing_text:1b,color:"light_blue",messages:["Glow",{text:"and",color:"black"},"",""]}}',
      "fill 29 -60 7 30 -60 7 minecraft:oak_planks",
      `summon minecraft:item_frame 29 -60 6 {Tags:["view_test"],Facing:2b,Fixed:1b,Item:{id:"minecraft:compass",count:1,components:{"minecraft:enchantment_glint_override":true}}}`,
      `summon minecraft:item_frame 30 -60 6 {Tags:["view_test"],Facing:2b,Fixed:1b,Item:{id:"minecraft:clock",count:1,components:{"minecraft:enchantment_glint_override":true}}}`,
    ],
    undo: [
      "fill 19 -61 5 21 -61 7 minecraft:grass_block",
      "setblock 20 -60 6 minecraft:air",
      "setblock 23 -61 6 minecraft:grass_block",
      "setblock 25 -60 7 minecraft:air",
      "setblock 27 -60 6 minecraft:air",
      "kill @e[tag=view_test]",
      "fill 29 -60 7 30 -60 7 minecraft:air",
      "kill @e[type=minecraft:item,x=25,y=-60,z=6,distance=..8]",
    ],
  },
] satisfies ReadonlyArray<Shot>) {
  test.skipIf(!hasChrome)(`the browser draws the client's ${shot.name}`, () =>
    Effect.runPromise(Effect.gen(function* () {
      const { covered, off, mean } = yield* shoot(shot);
      const [share, meanAtMost] = shot.tolerance ?? [0.001, 0.1];
      expect(covered).toBeGreaterThan(1_000_000);
      expect(off / covered).toBeLessThan(share);
      expect(mean).toBeLessThan(meanAtMost);
    })), 420_000);
}
