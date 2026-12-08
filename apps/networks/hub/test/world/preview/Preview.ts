import { Array, Effect, FileSystem, Path, Schema } from "effect";
import * as Environment from "../../../../../../packages/sdk/view/src/Environment.ts";
import { browserFrame, encode, hasChrome } from "../../../../../../packages/sdk/view/test/frames.ts";
import { jar } from "../../../../../../packages/sdk/view/test/jar.ts";
import { Report } from "../../../../../../packages/sdk/view/test/scene/report.ts";
import * as Facts from "./Facts.ts";
import * as Images from "./Images.ts";
import * as Stream from "./Stream.ts";

// Pictures of a composed world without a server or a client, for whoever designs it: from above and isometric, drawn
// in Bun from the textures' colors, and in perspective from any eye, drawn by `@minekube/view` in headless Chrome with
// the client's own models, textures and shaders from the world stream a client would send (`Stream.ts`). Perspective
// needs Google Chrome and the 26.3 client JAR (`mk client` downloads it); without them only the cheap pictures are made.

/** A camera: where the eye is, which way it looks (Minecraft's yaw, 0 south, 180 north; pitch, positive down). */
export interface View {
  readonly name: string;
  readonly eye: readonly [number, number, number];
  readonly yaw: number;
  readonly pitch: number;
  /** Vertical field of view in degrees, 70 by default as the client's. */
  readonly fov?: number | undefined;
}

export interface Options {
  /** The folder pictures go in, and the prefix of their names. */
  readonly out: string;
  readonly name: string;
  readonly views?: ReadonlyArray<View> | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** The light: noon, or a low evening sun as a 26.3 client reported it. */
  readonly environment?: "noon" | "evening" | undefined;
  /** Pixels a block in the cheap pictures. */
  readonly scale?: number | undefined;
}

/** Fog far enough for a hall: the client's at 16 chunks. */
const far = { renderDistanceStart: 230.4, renderDistanceEnd: 256, skyEnd: 256 };

const environments: Record<"noon" | "evening", Environment.Environment> = {
  noon: { ...Environment.noon, fog: { ...Environment.noon.fog, ...far } },
  evening: {
    ...Environment.noon,
    lightmap: { ...Environment.noon.lightmap, skyFactor: 0.62, skyLightColor: [0.78, 0.72, 0.86] },
    fog: { ...Environment.noon.fog, ...far, color: [0.6990860104560852, 0.37071457505226135, 0.2782275676727295, 1] },
    sky: {
      ...Environment.noon.sky,
      sunAngle: 1.47,
      moonAngle: 4.61,
      starAngle: 1.47,
      starBrightness: 0.05,
      sunriseColor: [0.8518798351287842, 0.3811836838722229, 0.20000000298023224, 0.9960784316062927],
      skyColor: [0.23751264810562134, 0.33053845167160034, 0.5047143697738647],
    },
  },
};

/**
 * The client's projection (reversed depth, near plane 0.05) and view rotation for a camera: `Rx(pitch) * Ry(yaw +
 * 180)`, column-major, as `CameraRenderState` has them.
 */
export const camera = (view: View, width: number, height: number) => {
  const f = 1 / Math.tan(((view.fov ?? 70) * Math.PI) / 360);
  const projection = [f / (width / height), 0, 0, 0, 0, f, 0, 0, 0, 0, 1.0000488758087158, -1, 0, 0, 0.10000244528055191, 0];
  const a = ((view.yaw + 180) * Math.PI) / 180, b = (view.pitch * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  // Rows of Rx(b) * Ry(a).
  const rows = [
    [ca, 0, sa],
    [sb * sa, cb, -sb * ca],
    [-cb * sa, sb, cb * ca],
  ];
  const viewRotation = [rows[0][0], rows[1][0], rows[2][0], 0, rows[0][1], rows[1][1], rows[2][1], 0, rows[0][2], rows[1][2], rows[2][2], 0, 0, 0, 0, 1];
  return { position: view.eye, projection, viewRotation };
};

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Report));

/** Draws `sections` (composed, as `Testing.compose` or the host has them) into PNGs; the paths written. */
export const render = Effect.fn("Preview.render")(function* (sections: ReadonlyMap<number, Uint16Array>, options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const table = yield* Facts.load(jar);
  const volume = Stream.volume(sections, table);
  if (volume === undefined) return [];
  yield* fs.makeDirectory(options.out, { recursive: true });
  const written: Array<string> = [];
  const write = (file: string, image: Images.Image) =>
    Effect.gen(function* () {
      const target = path.join(options.out, `${options.name}-${file}.png`);
      yield* fs.writeFile(target, encode(image));
      written.push(target);
    });
  yield* write("top", Images.topDown(volume, options.scale ?? 4));
  yield* write("iso", Images.isometric(volume, options.scale ?? 4));
  const views = options.views ?? [];
  if (views.length === 0 || !hasChrome) return written;
  const stream = yield* Stream.stream(volume);
  const width = options.width ?? 1280, height = options.height ?? 720;
  const environment = environments[options.environment ?? "evening"];
  yield* Effect.forEach(views, (view) =>
    Effect.gen(function* () {
      const scene = yield* encodeReport({ ...environment, time: 0, window: { width, height }, camera: camera(view, width, height), blocks: [] });
      const image = yield* browserFrame(`${import.meta.dir}/../../../../../../packages/sdk/view/test/terrain/page.ts`, { width, height }, {
        "/scene.json": () => new Response(scene, { headers: { "content-type": "application/json" } }),
        "/stream.ndjson": () => new Response(stream),
        "/draw.json": () => new Response(`{"entities":false}`, { headers: { "content-type": "application/json" } }),
      });
      yield* write(view.name, image);
    }), { discard: true, concurrency: 1 });
  return Array.fromIterable(written);
});
