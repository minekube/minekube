import { Client, Jvm, make } from "@minekube/client";
import { Effect, Schedule, Schema } from "effect";
import { lights } from "../../camera/entities.ts";
import { clouds, sky } from "../../camera/sky.ts";

// A screenshot from the client and everything it drew it with, for `scene.e2e.ts` to draw the same
// frame in the browser and compare. The test places blocks and the camera through the server, then
// writes `<game directory>/minekube/oracle/scene-request.json`; this bundle waits until every
// section around is drawn and writes `scene.png` (the client's own screenshot) and `scene.json`:
// the camera, the lightmap and fog state, the face shading, the entity lights, and for each block the test names its
// tint and light, as the client works them out. Runs in a client by `scene.e2e.ts`, never by players.
const Files = Java.type("java.nio.file.Files");
const Screenshot = Java.type("net.minecraft.client.Screenshot");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Direction = Java.type("net.minecraft.core.Direction");
const LightCoordsUtil = Java.type("net.minecraft.util.LightCoordsUtil");
const CloudStatus = Java.type("net.minecraft.client.CloudStatus");

/** What the test asks for in `scene-request.json`. */
const Request = Schema.fromJsonString(Schema.Struct({
  blocks: Schema.Array(Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite })),
  /** The Clouds option for the screenshot: `OFF` unless asked. */
  clouds: Schema.optionalKey(Schema.Literals(["OFF", "FAST", "FANCY"])),
}));

const vector3 = (vector: $org.joml.Vector3fc) => [vector.x(), vector.y(), vector.z()];
const matrix = (value: $org.joml.Matrix4f) => {
  const out: Array<number> = [];
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) out.push(value.get(column, row));
  return out;
};

export default make(Effect.gen(function* () {
  const { minecraft } = yield* Client;
  const directory = minecraft.gameDirectory.toPath().resolve("minekube/oracle");
  yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
  const request = directory.resolve("scene-request.json");

  // The same picture on every machine: no GUI, no view bobbing, no clouds (unless asked), 70
  // degrees. FOV effects stay: the browser takes the projection the client used.
  const options = minecraft.options;
  if (!minecraft.gui.hud.isHidden()) minecraft.gui.hud.toggle();
  options.bobView().set(false);
  options.fov().set(70);
  options.cloudStatus().set(CloudStatus.OFF);
  options.entityShadows().set(true);

  const asked = yield* Effect.gen(function* () {
    if (!Files.exists(request)) return yield* Effect.fail("no request yet");
    return yield* Schema.decodeEffect(Request)(String(yield* Jvm.attempt(Files, (files) => files.readString(request))));
  }).pipe(Effect.retry(Schedule.spaced("500 millis")), Effect.orDie);
  options.cloudStatus().set(CloudStatus.valueOf(asked.clouds ?? "OFF"));

  // Every section around drawn, then a few quiet frames for fades and the lightmap to settle.
  yield* Effect.sync(() => minecraft.levelRenderer.hasRenderedAllSections() && minecraft.level !== null).pipe(
    Effect.filterOrFail((done) => done, () => "drawing"),
    Effect.retry(Schedule.spaced("200 millis")),
    Effect.orDie,
  );
  yield* Effect.sleep("3 seconds");

  const state = minecraft.gameRenderer.gameRenderState();
  const camera = state.levelRenderState.cameraRenderState;
  const lightmap = state.lightmapRenderState;
  const fog = camera.fogData;
  const level = minecraft.level;
  const lighting = level.cardinalLighting();
  const window = minecraft.getWindow();
  const colors = minecraft.getBlockColors();
  const blocks = asked.blocks.map(({ x, y, z }) => {
    const pos = new BlockPos(x, y, z);
    const blockState = level.getBlockState(pos);
    const tints = colors.getTintSources(blockState);
    const light: Record<string, number> = { self: LightCoordsUtil.getLightCoords(level, pos) };
    for (const direction of Direction.values()) {
      const packed = LightCoordsUtil.getLightCoords(level, pos.relative(direction));
      light[String(direction.getSerializedName())] = packed;
    }
    return {
      x, y, z,
      state: String(blockState),
      tints: Array.from({ length: tints.size() }, (_, index) => tints.get(index).colorInWorld(blockState, level, pos)),
      light,
    };
  });

  // The client's clock when it drew the screenshot, to pose entities from the stream as they were.
  const time = Date.now();
  yield* Effect.callback<void>((resume) => {
    Screenshot.grab(minecraft.gameDirectory, "scene.png", minecraft.gameRenderer.mainRenderTarget(), 1, () => resume(Effect.void));
  });
  const scene = {
    time,
    window: { width: window.getWidth(), height: window.getHeight() },
    camera: {
      position: [camera.pos.x, camera.pos.y, camera.pos.z],
      xRot: camera.xRot,
      yRot: camera.yRot,
      projection: matrix(camera.projectionMatrix),
      viewRotation: matrix(camera.viewRotationMatrix),
    },
    lightmap: {
      skyFactor: lightmap.skyFactor,
      blockFactor: lightmap.blockFactor,
      nightVisionFactor: lightmap.nightVisionEffectIntensity,
      darknessScale: lightmap.darknessEffectScale,
      bossOverlayDarkening: lightmap.bossOverlayWorldDarkening,
      brightness: lightmap.brightness,
      blockLightTint: vector3(lightmap.blockLightTint),
      skyLightColor: vector3(lightmap.skyLightColor),
      ambientColor: vector3(lightmap.ambientColor),
      nightVisionColor: vector3(lightmap.nightVisionColor),
    },
    fog: {
      color: [fog.color.x, fog.color.y, fog.color.z, fog.color.w],
      environmentalStart: fog.environmentalStart,
      environmentalEnd: fog.environmentalEnd,
      renderDistanceStart: fog.renderDistanceStart,
      renderDistanceEnd: fog.renderDistanceEnd,
      skyEnd: fog.skyEnd,
      cloudEnd: fog.cloudEnd,
    },
    shades: { down: lighting.down(), up: lighting.up(), north: lighting.north(), south: lighting.south(), west: lighting.west(), east: lighting.east() },
    lights: lights(level),
    globals: { glintAlpha: minecraft.gameRenderer.gameRenderState().optionsRenderState.glintStrength },
    sky: sky(minecraft),
    clouds: clouds(minecraft),
    gameTime: level.getGameTime(),
    blocks,
  };
  const temporary = directory.resolve("scene.json.tmp");
  yield* Jvm.attempt(Files, (files) => files.writeString(temporary, JSON.stringify(scene)));
  yield* Jvm.attempt(Files, (files) => files.deleteIfExists(directory.resolve("scene.json")));
  yield* Jvm.attempt(Files, (files) => files.move(temporary, directory.resolve("scene.json")));
}));
