import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Assets from "../../src/Assets.ts";
import * as Atlas from "../../src/Atlas.ts";
import type * as Environment from "../../src/Environment.ts";
import * as Gallery from "../../src/Gallery.ts";
import * as Renderer from "../../src/Renderer.ts";
import * as Terrain from "../../src/Terrain.ts";
import * as World from "../../src/World.ts";
import * as Zip from "../../src/Zip.ts";

// The browser half of `terrain.e2e.ts`: builds the world from the client's stream
// (`/stream.ndjson`), meshes every section, and draws it with the camera and environment the client
// reported in `/scene.json` when it took its screenshot, on a transparent background. Sets the
// title to "drawn" (or the error) when the frame is on screen.

interface Scene extends Environment.Environment {
  readonly window: { readonly width: number; readonly height: number };
  readonly camera: Renderer.View;
}

const draw = Effect.gen(function* () {
  const fetched = (url: string) => Effect.promise(() => fetch(url).then((response) => response.text()));
  const scene = JSON.parse(yield* fetched("/scene.json")) as Scene;
  const decode = Schema.decodeUnknownSync(World.FrameJson);
  const frames = (yield* fetched("/stream.ndjson")).split("\n").filter((line) => line !== "").map((line) => decode(line));
  const jar = new URL("/26.3.jar", location.href).href;
  const size = Number((yield* Effect.promise(() => fetch(jar, { method: "HEAD" }))).headers.get("content-length"));
  const assets = yield* Assets.read(yield* Zip.open(jar, size), "26.3");
  const atlas = Atlas.stitch(yield* Gallery.sprites(assets));
  const terrain = Terrain.make(assets, atlas);
  for (const frame of frames) terrain.apply(frame);
  terrain.mesh(scene.camera.position, Number.POSITIVE_INFINITY);
  const canvas = document.createElement("canvas");
  canvas.style.cssText = `display:block;width:${scene.window.width}px;height:${scene.window.height}px`;
  document.body.append(canvas);
  setTimeout(() => (document.title = "drawn"), 1000);
  return yield* Renderer.run(canvas, {
    atlas, meshes: terrain.meshes, environment: () => scene, eye: () => scene.camera, transparent: true, dpr: 1,
  });
});

Effect.runFork(draw.pipe(
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
  Effect.catchCause((cause) => Effect.sync(() => (document.title = `failed: ${cause}`))),
));
