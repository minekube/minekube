// The browser draws the sky like the client: a real client runs the camera bundle and the
// screenshot oracle (`oracle/scene.ts`) on the dev server and looks west over the launcher world at
// dusk, at the setting sun, its glow and the first stars; up at fancy clouds from below, and down at
// them from above; with ticks frozen. Headless Chrome draws the same frame from the client's stream
// (`terrain/page.ts`). Every pixel is compared; `.dev/view/<name>-diff.png` shows client, browser
// and difference side by side. Run with
// `bun run test:e2e`; needs the dev server, Java 25 and Google Chrome.
import { BunServices } from "@effect/platform-bun";
import { defaultServer } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { expect, test } from "bun:test";
import { Console, Effect, FileSystem, Path, Schedule } from "effect";
import * as Png from "../src/Png.ts";
import { client, daemon } from "./client.ts";
import { browserFrame, compare, encode, hasChrome } from "./frames.ts";

/** The client's screenshot at `time` of day from `place` (`x y z yaw pitch`), and the browser's frame from its stream. */
const shoot = (name: string, time: number, place: string, clouds: "OFF" | "FAST" | "FANCY") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    const { directory, oracle, ready } = yield* client("Sky", ["camera/camera.ts", "test/oracle/scene.ts"]);
    yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
    yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
    yield* send("list").pipe(Effect.filterOrFail((list) => list.includes("Sky")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    const before = Number(/is at (\d+)/.exec(yield* send("time query day"))?.[1] ?? "1000");
    yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${before}`)));
    yield* Effect.addFinalizer(() => Effect.ignore(send("tick unfreeze")));
    yield* send("gamemode spectator Sky");
    yield* send("weather clear");
    yield* send(`time set ${time}`);
    yield* send(`tp Sky ${place}`);
    yield* Effect.sleep("3 seconds");
    yield* send("tick freeze");
    yield* Effect.sleep("1 second");
    yield* fs.writeFileString(path.join(oracle, "scene-request.json"), JSON.stringify({ blocks: [], clouds }));
    yield* ready("scene.json", "2 minutes");
    yield* send("tick unfreeze");
    const report = JSON.parse(yield* fs.readFileString(path.join(oracle, "scene.json")));
    const screenshot = yield* Png.decode(yield* fs.readFile(path.join(directory, "screenshots/scene.png")));

    // The stream, once the camera sent every section in view: no new section for three seconds.
    const file = path.join(directory, "minekube/world/stream.ndjson");
    const sections = Effect.map(fs.readFileString(file), (text) => text.split("\n").filter((line) => line.startsWith(`{"_tag":"Section"`)).length);
    let last = -1;
    yield* Effect.gen(function* () {
      const now = yield* sections;
      const settled = now === last;
      last = now;
      if (!settled) return yield* Effect.fail("still sending");
    }).pipe(Effect.retry(Schedule.spaced("3 seconds")), Effect.timeout("2 minutes"));
    const stream = yield* fs.readFileString(file);
    yield* Console.log(`${name}: sky ${JSON.stringify(report.sky)}, clouds ${JSON.stringify(report.clouds)}`);

    const out = `${import.meta.dir}/../../../.dev/view`;
    yield* fs.makeDirectory(`${out}/${name}`, { recursive: true });
    yield* fs.writeFileString(`${out}/${name}/scene.json`, JSON.stringify(report));
    yield* fs.writeFileString(`${out}/${name}/stream.ndjson`, stream);
    yield* fs.writeFile(`${out}/${name}/client.png`, encode(screenshot));
    const ours = yield* browserFrame(`${import.meta.dir}/terrain/page.ts`, report.window, {
      "/scene.json": () => Response.json(report),
      "/stream.ndjson": () => new Response(stream),
    });
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);
    const comparison = compare(screenshot, ours);
    yield* fs.writeFile(`${out}/${name}-diff.png`, encode(comparison.sideBySide));
    yield* Console.log(`${name}: compared ${comparison.covered} pixels with the client: ${comparison.off} differ by more than 8 of 255, mean difference ${comparison.mean.toFixed(2)}`);
    return { report, ...comparison };
  }).pipe(Effect.scoped, Effect.provide(daemon), Effect.provide(BunServices.layer));

test.skipIf(!hasChrome)("the browser draws the client's sky at dusk from its stream", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { report, covered, off, mean } = yield* shoot("sky", 12700, "0.5 -50 0.5 90 -12", "OFF");
    expect(report.sky.sunriseColor[3]).toBeGreaterThan(0);
    expect(covered).toBeGreaterThan(1_000_000);
    expect(off / covered).toBeLessThan(0.001);
    expect(mean).toBeLessThan(0.1);
  })), 420_000);

test.skipIf(!hasChrome)("the browser draws the client's fancy clouds from below and above", () =>
  Effect.runPromise(Effect.gen(function* () {
    for (const [name, place] of [["clouds-below", "0.5 150 0.5 30 -35"], ["clouds-above", "0.5 230 0.5 -60 40"]] as const) {
      const { report, covered, off, mean } = yield* shoot(name, 6000, place, "FANCY");
      expect(report.clouds.status).toBe("FANCY");
      expect(covered).toBeGreaterThan(1_000_000);
      expect(off / covered).toBeLessThan(0.001);
      expect(mean).toBeLessThan(0.1);
    }
  })), 840_000);
