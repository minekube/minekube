import { Array, Cause, Effect } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Assets from "../../src/Assets.ts";
import * as Atlas from "../../src/Atlas.ts";
import * as BlockState from "../../src/BlockState.ts";
import * as Gallery from "../../src/Gallery.ts";
import * as Lighter from "../../src/Lighter.ts";
import * as Mesh from "../../src/Mesh.ts";
import * as Model from "../../src/Model.ts";
import * as Renderer from "../../src/Renderer.ts";
import * as Zip from "../../src/Zip.ts";
import { Report } from "./report.ts";

// The browser half of `scene.e2e.ts`: draws the blocks the client reported in `scene.json`, in
// their full states, with the tints, light, environment and camera it reported, at the client's window size, on a
// transparent background. Sets the title to "drawn" (or the error) when the frame is on screen.

/** Whether `quad` lies on its block's face toward its direction, so it takes the light beyond it. */
const onFace = (quad: Model.Quad) => {
  const axis = { down: 1, up: 1, north: 2, south: 2, west: 0, east: 0 }[quad.direction];
  const edge = quad.direction === "down" || quad.direction === "north" || quad.direction === "west" ? 0 : 1;
  return Array.every([0, 1, 2, 3], (vertex) => Math.abs(quad.positions[vertex * 3 + axis] - edge) < 1e-4);
};

const draw = Effect.gen(function* () {
  const scene = yield* HttpClient.get("/scene.json").pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Report)));
  const bytes = yield* HttpClient.get("/26.3.jar").pipe(Effect.flatMap((response) => response.arrayBuffer));
  const zip = yield* Zip.open(new Uint8Array(bytes));
  const assets = yield* Assets.read(zip, "26.3");
  const sprites = yield* Gallery.sprites(assets);
  const atlas = Atlas.stitch(sprites);
  const blocks = yield* Effect.forEach(scene.blocks, (reported) => Effect.gen(function* () {
    // Every property of the state, as the client has it.
    const parsed = BlockState.parse(reported.state);
    const definition = parsed === undefined ? undefined : assets.blockstates.get(parsed.name);
    if (parsed === undefined || definition === undefined) return yield* Effect.die(new Error(`No blockstate for ${reported.state}`));
    const quads = Array.flatMap(BlockState.choose(definition, parsed.properties, BlockState.seed(reported.x, reported.y, reported.z)), (variant) => Model.bake(Model.resolve(assets.models, variant.model), variant).quads);
    return {
      x: reported.x, y: reported.y, z: reported.z, quads,
      tint: (index: number) => (reported.tints[index] ?? -1) >>> 0,
      lit: (quad: Model.Quad) => Lighter.plain(quad, scene.shades, reported.light[onFace(quad) ? quad.direction : "self"]),
    };
  }), { concurrency: 1 });
  const placed = { origin: [0, 0, 0] as const, layers: Mesh.build(atlas, blocks) };
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `display:block;width:${scene.window.width}px;height:${scene.window.height}px`;
  document.body.append(canvas);
  yield* Effect.forkScoped(Effect.sleep("1 second").pipe(Effect.andThen(Effect.sync(() => (document.title = "drawn")))));
  return yield* Renderer.run(canvas, {
    atlas, meshes: () => [placed], environment: () => scene, transparent: true, dpr: 1,
    eye: () => scene.camera,
  });
});

Effect.runFork(draw.pipe(
  Effect.scoped,
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the page's entry point, with the HTTP client it fetches the scene and the JAR with
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) => Effect.sync(() => (document.title = `failed: ${Cause.pretty(cause)}`))),
));
