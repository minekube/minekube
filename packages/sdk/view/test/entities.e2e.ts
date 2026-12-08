// The browser draws entities like the client: a real client runs the camera bundle
// (`camera/camera.ts`) and the screenshot oracle (`oracle/scene.ts`) on the dev server and looks at
// a pig, a zombie in armor with a sword (both enchanted, with the glint), an armor stand, a villager, a chest, items on the ground, an
// item frame, a named furnace minecart, a mannequin with a skin, a charged creeper, a falling block, a row of animated blocks, a sign and a pig on a leash, all
// with their shadows on the launcher world's grass in
// daylight. The server's ticks are frozen while it takes the screenshot, so the client draws every
// entity at the end of a tick, as the camera streams them. Headless Chrome builds the same frame
// from the stream with `@minekube/view` and draws it twice: whole, and without the entities. Pixels
// where the entities show (the two differ) are compared; `.dev/view/entities-diff.png` shows client,
// browser and difference side by side. Run with `bun run test:e2e`; needs the dev server, Java 25
// and Google Chrome.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Array, Console, Effect, FileSystem, Layer, Path, Schedule, Schema, String } from "effect";
import * as Png from "../src/Png.ts";
import * as World from "../src/World.ts";
import { client, daemon } from "./client.ts";
import { browserFrame, compare, encode, hasChrome } from "./frames.ts";
import { Report } from "./scene/report.ts";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReport = Schema.decodeEffect(Schema.fromJsonString(Report));

/** Still, silent, unhurt and facing the camera (north): the same picture every time. */
const still = "Tags:[\"view_test\"],NoAI:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b,Rotation:[180f,0f]";
const armor = (slot: string, item: string, extra = "") => `${slot}:{id:"minecraft:${item}",count:1${extra}}`;

const item = (id: string, count = 1) => `Item:{id:"minecraft:${id}",count:${count}}`;
/** On the ground, never picked up or gone, not moving. */
const lying = "Tags:[\"view_test\"],PickupDelay:32767s,Age:-32768s,Motion:[0d,0d,0d]";

/** South of the camera, on the grass (y -61) east of spawn. */
const scene = [
  // Animated textures, stopped with the ticks: some mix two frames (magma, prismarine), some change every tick (the saw).
  "setblock 48 -60 59 minecraft:magma_block",
  "setblock 50 -60 59 minecraft:sea_lantern",
  "setblock 54 -60 59 minecraft:prismarine",
  "setblock 56 -60 59 minecraft:stonecutter",
  "setblock 58 -60 59 minecraft:lantern",
  // On a leash, tied to a fence.
  "setblock 49 -60 51 minecraft:oak_fence",
  `summon minecraft:pig 50.5 -60 52.5 {${still},leash:[I;49,-60,51]}`,
  `summon minecraft:zombie 52.5 -60 52.5 {${still},equipment:{mainhand:{id:"minecraft:iron_sword",count:1,components:{"minecraft:enchantment_glint_override":true}},${Array.join([
    armor("head", "iron_helmet"),
    armor("chest", "diamond_chestplate", `,components:{"minecraft:enchantment_glint_override":true}`),
    armor("legs", "leather_leggings", `,components:{"minecraft:dyed_color":11546150}`),
    armor("feet", "golden_boots"),
  ], ",")}}}`,
  `summon minecraft:armor_stand 54.5 -60 52.5 {${still},ShowArms:1b}`,
  `summon minecraft:villager 56.5 -60 52.5 {${still},VillagerData:{type:"minecraft:plains",profession:"minecraft:farmer",level:2}}`,
  "setblock 58 -60 52 minecraft:chest[facing=north]",
  `summon minecraft:item 52.5 -60 50.5 {${lying},${item("apple")}}`,
  `summon minecraft:item 55.5 -60 50.5 {${lying},${item("stone", 5)}}`,
  "setblock 56 -60 56 minecraft:oak_planks",
  `summon minecraft:item_frame 56 -60 55 {Tags:["view_test"],Facing:2b,Fixed:1b,${item("diamond")}}`,
  // Tinted by the item: grass by its color map, leather by its dye.
  `summon minecraft:item 50.5 -60 50.5 {${lying},${item("grass_block")}}`,
  `summon minecraft:item 57.5 -60 50.5 {${lying},Item:{id:"minecraft:leather_helmet",count:1,components:{"minecraft:dyed_color":3949738}}}`,
  // A name tag: living entities show theirs only with the HUD, which the screenshot hides.
  `summon minecraft:furnace_minecart 59.5 -60 55.5 {Tags:["view_test"],Rotation:[90f,0f],CustomName:"Minekube",CustomNameVisible:1b}`,
  // Notch's skin, from Mojang (the default skin when offline, in both).
  `summon minecraft:mannequin 49.5 -60 55.5 {${still},profile:{name:"Notch"}}`,
  // Charged: the swirl's texture moves with its age (\`APPLY_TEXTURE_MATRIX\`).
  `summon minecraft:creeper 52.5 -60 57.5 {${still},powered:1b}`,
  // A falling block held in the air, drawn by the client's block renderer.
  `summon minecraft:falling_block 51.5 -59.5 50.5 {Tags:["view_test"],NoGravity:1b,Time:-2147483648,BlockState:"minecraft:oak_leaves"}`,
  'setblock 48 -60 53 minecraft:oak_sign[rotation=8]{front_text:{messages:["Watch",{text:"in the",color:"red"},{text:"browser",bold:true},""]}}',
];

test.skipIf(!hasChrome)("the browser draws the client's entities from its stream", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    const { directory, oracle, ready } = yield* client("Entities", ["camera/camera.ts", "test/oracle/scene.ts"]);
    yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
    yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
    yield* send("list").pipe(Effect.filterOrFail((list) => String.includes(list, "Entities")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    const day = yield* send("time query day");
    const time = Number(/is at (\d+)/.exec(day)?.[1] ?? "1000");
    yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${time}`)));
    const clear = Effect.gen(function* () {
      yield* send("kill @e[tag=view_test]");
      yield* send("setblock 58 -60 52 minecraft:air");
      yield* send("setblock 56 -60 56 minecraft:air");
      yield* send("setblock 48 -60 53 minecraft:air");
      yield* send("setblock 49 -60 51 minecraft:air");
      yield* send("fill 47 -60 59 59 -60 59 minecraft:air");
      // What the killed frame and minecart dropped.
      yield* send("kill @e[type=minecraft:item,x=54,y=-60,z=52,distance=..12]");
    });
    yield* Effect.addFinalizer(() => Effect.ignore(clear));
    // A zombie needs a difficulty other than peaceful.
    const was = yield* send("difficulty");
    const named = /The difficulty is (\w+)/.exec(was)?.[1];
    const difficulty = named === undefined ? "easy" : String.toLowerCase(named);
    yield* Effect.addFinalizer(() => Effect.ignore(send(`difficulty ${difficulty}`)));
    if (difficulty === "peaceful") yield* send("difficulty easy");
    yield* send("gamemode spectator Entities");
    yield* send("time set noon");
    yield* send("weather clear");
    yield* clear;
    for (const line of scene) {
      const reply = yield* send(line);
      if (!/Summoned|Changed|Placed/.test(reply)) return yield* Effect.die(new Error(`${line}: ${reply}`));
    }
    yield* send("tp Entities 54.5 -58.2 47.5 0 15");
    yield* Effect.sleep("3 seconds");
    // Frozen, the client draws every entity at the end of its last tick, without moving it.
    yield* Effect.addFinalizer(() => Effect.ignore(send("tick unfreeze")));
    // Slimes spawn on the flat world and hop around, leaving particles, and items lie around; the
    // browser draws neither yet. Into the void with the slimes, which removes them without
    // splitting them here, and a moment for their particles to fade.
    yield* send("tp @e[type=minecraft:slime,x=54,y=-60,z=52,distance=..64] 54 -300 52");
    yield* send("kill @e[type=minecraft:item,tag=!view_test,x=54,y=-60,z=52,distance=..64]");
    yield* Effect.sleep("1500 millis");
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
    const lines = String.split(stream, "\n");
    const decodeModels = Schema.decodeEffect(Schema.fromJsonString(World.Models));
    const models = yield* Effect.forEach(Array.filter(lines, (line) => String.startsWith(line, `{"_tag":"Models"`)), (line) => decodeModels(line), { concurrency: 1 });
    const count = Array.reduce(models, 0, (sum, frame) => sum + frame.models.length);
    const renderTypes = Array.flatMap(models, (frame) => Array.map(frame.renderTypes, (type) => `${type.name} ${type.texture}`));
    yield* Console.log(`stream: ${(stream.length / 1e6).toFixed(1)} MB, ${count} models, render types ${Array.join(renderTypes, ", ")}`);

    const out = `${import.meta.dir}/../../../../.dev/view`;
    yield* fs.makeDirectory(`${out}/entities`, { recursive: true });
    yield* fs.writeFileString(`${out}/entities/scene.json`, reported);
    yield* fs.writeFileString(`${out}/entities/stream.ndjson`, stream);
    yield* fs.copyFile(path.join(directory, "screenshots/scene.png"), `${out}/entities/client.png`);
    const frame = (draw: { readonly terrain: boolean; readonly entities: boolean }) =>
      browserFrame(`${import.meta.dir}/terrain/page.ts`, report.window, {
        "/scene.json": () => new Response(reported, { headers: { "content-type": "application/json" } }),
        "/stream.ndjson": () => new Response(stream),
        "/draw.json": () => Response.json(draw),
      });
    const whole = yield* frame({ terrain: true, entities: true });
    const terrain = yield* frame({ terrain: true, entities: false });
    expect([whole.width, whole.height]).toEqual([screenshot.width, screenshot.height]);
    // The whole frame where an entity shows, transparent elsewhere.
    const shown = { ...whole, pixels: whole.pixels.map((pixel, at) => (pixel === terrain.pixels[at] ? 0 : pixel)) };

    const entities = compare(screenshot, shown);
    const all = compare(screenshot, whole);
    yield* fs.writeFile(`${out}/entities-diff.png`, encode(entities.sideBySide));
    yield* fs.writeFile(`${out}/entities-whole-diff.png`, encode(all.sideBySide));
    yield* Console.log(`entities: compared ${entities.covered} pixels with the client: ${entities.off} differ by more than 8 of 255, mean difference ${entities.mean.toFixed(2)}; ${entities.outlineOff} of ${entities.outline} outline pixels differ`);
    yield* Console.log(`whole frame: compared ${all.covered} pixels: ${all.off} differ by more than 8 of 255, mean difference ${all.mean.toFixed(2)}`);
    expect(entities.covered).toBeGreaterThan(20_000);
    expect(entities.off / entities.covered).toBeLessThan(0.001);
    // The glint moves with the clock and the swirl with the creeper's age: the camera samples both at
    // the end of a tick, the frozen client draws them a little later, a fraction of a texel apart.
    expect(entities.mean).toBeLessThan(0.15);
    expect(all.off / all.covered).toBeLessThan(0.001);
  })).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 420_000);
