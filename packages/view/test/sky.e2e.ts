// The browser draws the sky like the client: a real client runs the camera bundle and the
// screenshot oracle (`oracle/scene.ts`) on the dev server and looks west over the launcher world at
// dusk, at the setting sun, its glow and the first stars, with ticks frozen; headless Chrome draws
// the same frame from the client's stream (`terrain/page.ts`). Every pixel is compared;
// `.dev/view/sky-diff.png` shows client, browser and difference side by side. Run with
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

test.skipIf(!hasChrome)("the browser draws the client's sky from its stream", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultServer;
    const properties = yield* readProperties(server);
    const send = (line: string) => rcon({ host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" }, line);
    const { directory, oracle, ready } = yield* client("Sky", ["camera/camera.ts", "test/oracle/scene.ts"]);
    yield* fs.remove(path.join(oracle, "scene.json"), { force: true });
    yield* fs.remove(path.join(oracle, "scene-request.json"), { force: true });
    yield* send("list").pipe(Effect.filterOrFail((list) => list.includes("Sky")), Effect.retry({ times: 240, schedule: Schedule.spaced("1 second") }));
    const time = Number(/is at (\d+)/.exec(yield* send("time query day"))?.[1] ?? "1000");
    yield* Effect.addFinalizer(() => Effect.ignore(send(`time set ${time}`)));
    yield* Effect.addFinalizer(() => Effect.ignore(send("tick unfreeze")));
    yield* send("gamemode spectator Sky");
    yield* send("weather clear");
    yield* send("time set 12700");
    yield* send("tp Sky 0.5 -50 0.5 90 -12");
    yield* Effect.sleep("3 seconds");
    yield* send("tick freeze");
    yield* Effect.sleep("1 second");
    yield* fs.writeFileString(path.join(oracle, "scene-request.json"), JSON.stringify({ blocks: [] }));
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
    yield* Console.log(`sky: ${JSON.stringify(report.sky)}`);

    const out = `${import.meta.dir}/../../../.dev/view`;
    yield* fs.makeDirectory(`${out}/sky`, { recursive: true });
    yield* fs.writeFileString(`${out}/sky/scene.json`, JSON.stringify(report));
    yield* fs.writeFileString(`${out}/sky/stream.ndjson`, stream);
    const ours = yield* browserFrame(`${import.meta.dir}/terrain/page.ts`, report.window, {
      "/scene.json": () => Response.json(report),
      "/stream.ndjson": () => new Response(stream),
    });
    expect([ours.width, ours.height]).toEqual([screenshot.width, screenshot.height]);
    const { covered, off, mean, sideBySide } = compare(screenshot, ours);
    yield* fs.writeFile(`${out}/sky-diff.png`, encode(sideBySide));
    yield* Console.log(`compared ${covered} pixels with the client: ${off} differ by more than 8 of 255, mean difference ${mean.toFixed(2)}`);
    expect(report.sky.sunriseColor[3]).toBeGreaterThan(0);
    expect(covered).toBeGreaterThan(1_000_000);
    expect(off / covered).toBeLessThan(0.001);
    expect(mean).toBeLessThan(0.1);
  })).pipe(Effect.provide(daemon), Effect.provide(BunServices.layer))), 420_000);
