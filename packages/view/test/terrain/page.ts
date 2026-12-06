import { Array, Cause, Effect, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Animation from "../../src/Animation.ts";
import * as Assets from "../../src/Assets.ts";
import * as Clouds from "../../src/Clouds.ts";
import * as Atlas from "../../src/Atlas.ts";
import * as Entities from "../../src/Entities.ts";
import * as Gallery from "../../src/Gallery.ts";
import * as Mesher from "../../src/Mesher.ts";
import * as Renderer from "../../src/Renderer.ts";
import * as Sky from "../../src/Sky.ts";
import * as Terrain from "../../src/Terrain.ts";
import * as Particles from "../../src/Particles.ts";
import * as Weather from "../../src/Weather.ts";
import * as World from "../../src/World.ts";
import * as Zip from "../../src/Zip.ts";
import { Report } from "../scene/report.ts";

// The browser half of `terrain.e2e.ts` and `entities.e2e.ts`: builds the world from the client's
// stream (`/stream.ndjson`), meshes every section, poses every entity as it was last, and draws it
// with the camera and environment the client reported in `/scene.json` when it took its
// screenshot, under its sky; `/draw.json` may leave out the terrain, the entities or the sky (then
// on a transparent background).
// Sets the title to "drawn" (or the error) when the frame is on screen.
// The same script meshes in workers (`Mesher.serve`), as `/watch` does.

/** What `/draw.json` may leave out; everything is drawn by default. */
const Parts = Schema.Struct({
  terrain: Schema.optionalKey(Schema.Boolean),
  entities: Schema.optionalKey(Schema.Boolean),
  sky: Schema.optionalKey(Schema.Boolean),
});

const draw = Effect.gen(function* () {
  const scene = yield* HttpClient.get("/scene.json").pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Report)));
  const asked = yield* HttpClient.get("/draw.json").pipe(Effect.flatMap((response) =>
    response.status === 200 ? HttpClientResponse.schemaBodyJson(Parts)(response) : Effect.succeed({})));
  const parts = { terrain: true, entities: true, sky: true, ...asked };
  const decode = Schema.decodeEffect(World.FrameJson);
  const stream = yield* HttpClient.get("/stream.ndjson").pipe(Effect.flatMap((response) => response.text));
  const frames = yield* Effect.forEach(Array.filter(String.split(stream, "\n"), (line) => line !== ""), (line) => decode(line), { concurrency: 1 });
  const bytes = yield* HttpClient.get("/26.3.jar").pipe(Effect.flatMap((response) => response.arrayBuffer));
  const zip = yield* Zip.open(new Uint8Array(bytes));
  const assets = yield* Assets.read(zip, "26.3");
  const sprites = yield* Gallery.sprites(assets);
  const atlas = Atlas.stitch(sprites);
  const terrain = yield* Effect.acquireRelease(
    Effect.sync(() => Terrain.make(assets, atlas, { worker: () => new Worker(import.meta.url, { type: "module" }) })),
    (terrain) => Effect.sync(terrain.close),
  );
  // Entities as they were when the client took its screenshot.
  // Animated textures where they were then.
  const animation = Animation.make();
  const entities = yield* Entities.make(assets, { note: () => {}, at: () => scene.time }, animation);
  // The game time when the client took its screenshot, for the clouds.
  let tick: World.Tick | undefined;
  // The particles as the client last said before its screenshot.
  const particles = yield* Particles.make(assets);
  for (const frame of frames) {
    if (frame._tag !== "Particles" || frame.time <= scene.time) particles.apply(frame);
    terrain.apply(frame);
    if (frame._tag === "Tick" && (frame.time ?? 0) <= scene.time) tick = frame;
    if (frame._tag !== "Animate" || frame.time <= scene.time) animation.apply(frame);
    // The stream goes on after the screenshot; entities keep only the last seconds of it.
    if (frame._tag !== "Entities" || frame.time <= scene.time) entities.apply(frame);
  }
  terrain.mesh(scene.camera.position, Number.POSITIVE_INFINITY);
  while (terrain.stats().waiting > 0) yield* Effect.sleep("20 millis");
  // The entities' textures, read from the JAR as they are first needed.
  entities.batches(scene.camera.position);
  while (entities.stats().loading > 0) yield* Effect.sleep("20 millis");
  // And the particles' sprites.
  while (particles.stats().loading > 0) yield* Effect.sleep("20 millis");
  const rate = tick?.rate ?? 0;
  const partial = (since: number) => (rate === 0 ? 1 : Math.min(1, Math.max(0, (scene.time - since) * rate)));
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `display:block;width:${scene.window.width}px;height:${scene.window.height}px`;
  document.body.append(canvas);
  const cloudTexture = parts.sky ? yield* Clouds.texture(assets) : undefined;
  const weatherTextures = parts.sky ? yield* Weather.textures(assets) : undefined;
  if (parts.sky && (cloudTexture === undefined || weatherTextures === undefined)) return yield* Effect.die(new Error("The JAR has no cloud or weather textures"));
  yield* Effect.forkScoped(Effect.sleep("1 second").pipe(Effect.andThen(Effect.sync(() => (document.title = "drawn")))));
  return yield* Renderer.run(canvas, {
    atlas,
    meshes: () => (parts.terrain ? terrain.meshes() : []),
    entities: (eye) => (parts.entities ? entities.batches(eye) : []),
    environment: () => scene,
    animations: () => (sprite) => animation.at(sprite, scene.time),
    eye: () => scene.camera,
    ...(parts.sky ? { celestials: yield* Sky.celestials(assets) } : {}),
    ...(tick === undefined ? {} : { ticks: () => World.gameTicks(tick, scene.time) }),
    ...(parts.entities ? { particles: { state: particles, partial } } : {}),
    ...(cloudTexture === undefined || weatherTextures === undefined ? {} : { clouds: cloudTexture, weather: { textures: weatherTextures, state: terrain.weather } }),
    transparent: !parts.sky,
    dpr: 1,
  });
});

if (typeof document === "undefined") Mesher.serve();
else Effect.runFork(draw.pipe(
  Effect.scoped,
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the page's entry point, with the HTTP client it fetches the scene and the JAR with
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) => Effect.sync(() => (document.title = `failed: ${Cause.pretty(cause)}`))),
));
