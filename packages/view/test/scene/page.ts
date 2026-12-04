import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Assets from "../../src/Assets.ts";
import * as Atlas from "../../src/Atlas.ts";
import * as BlockState from "../../src/BlockState.ts";
import type * as Environment from "../../src/Environment.ts";
import * as Gallery from "../../src/Gallery.ts";
import * as Mesh from "../../src/Mesh.ts";
import * as Model from "../../src/Model.ts";
import * as Renderer from "../../src/Renderer.ts";
import * as Zip from "../../src/Zip.ts";

// The browser half of `scene.e2e.ts`: draws the blocks the client reported in `scene.json`, in
// their full states, with the tints, light, environment and camera it reported, at the client's window size, on a
// transparent background. Sets the title to "drawn" (or the error) when the frame is on screen.

export interface Scene extends Environment.Environment {
  readonly window: { readonly width: number; readonly height: number };
  readonly camera: {
    readonly position: readonly [number, number, number];
    readonly projection: ReadonlyArray<number>;
    readonly viewRotation: ReadonlyArray<number>;
  };
  readonly blocks: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    /** `BlockState.toString`: `Block{minecraft:oak_stairs}[facing=east,half=bottom,...]`. */
    readonly state: string;
    readonly tints: ReadonlyArray<number>;
    readonly light: Readonly<Record<string, number>>;
  }>;
}

/** Whether `quad` lies on its block's face toward its direction, so it takes the light beyond it. */
const onFace = (quad: Model.Quad) => {
  const axis = { down: 1, up: 1, north: 2, south: 2, west: 0, east: 0 }[quad.direction];
  const edge = quad.direction === "down" || quad.direction === "north" || quad.direction === "west" ? 0 : 1;
  return [0, 1, 2, 3].every((vertex) => Math.abs(quad.positions[vertex * 3 + axis]! - edge) < 1e-4);
};

const draw = Effect.gen(function* () {
  const json = <A>(url: string) => Effect.promise(() => fetch(url).then((response) => response.json() as Promise<A>));
  const scene = yield* json<Scene>("/scene.json");
  const jar = new URL("/26.3.jar", location.href).href;
  const size = Number((yield* Effect.promise(() => fetch(jar, { method: "HEAD" }))).headers.get("content-length"));
  const assets = yield* Assets.read(yield* Zip.open(jar, size), "26.3");
  const atlas = Atlas.stitch(yield* Gallery.sprites(assets));
  const blocks = scene.blocks.map((reported) => {
    // Every property of the state, as the client has it.
    const [, name, list = ""] = /^Block\{minecraft:([^}]+)\}(?:\[(.*)\])?$/.exec(reported.state)!;
    const properties = Object.fromEntries(list.split(",").filter((pair) => pair !== "").map((pair) => pair.split("=", 2) as [string, string]));
    const quads = BlockState.choose(assets.blockstates.get(name!)!, properties, BlockState.seed(reported.x, reported.y, reported.z))
      .flatMap((variant) => Model.bake(Model.resolve(assets.models, variant.model), variant).quads);
    return {
      x: reported.x, y: reported.y, z: reported.z, quads,
      tint: (index: number) => (reported.tints[index] ?? -1) >>> 0,
      light: (quad: Model.Quad) => reported.light[onFace(quad) ? quad.direction : "self"]!,
    };
  });
  const layers = Mesh.build(atlas, blocks, scene.shades);
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `display:block;width:${scene.window.width}px;height:${scene.window.height}px`;
  document.body.append(canvas);
  setTimeout(() => (document.title = "drawn"), 1000);
  return yield* Renderer.run(canvas, {
    atlas, layers, environment: scene, transparent: true, dpr: 1,
    eye: { position: scene.camera.position, projection: scene.camera.projection, viewRotation: scene.camera.viewRotation },
  });
});

Effect.runFork(draw.pipe(
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) => Effect.sync(() => (document.title = `failed: ${cause}`))),
));
