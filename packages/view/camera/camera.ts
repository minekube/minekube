import { Client, Jvm, MinecraftClient } from "@minekube/client";
import { Array, Clock, Effect, Equal, Record, Schedule, Schema, String } from "effect";
import * as Environment from "../src/Environment.ts";
import * as World from "../src/World.ts";
import * as Animations from "./animations.ts";
import * as Entities from "./entities.ts";
import * as Fluids from "./fluids.ts";
import * as Particles from "./particles.ts";
import { clouds, sky } from "./sky.ts";
import * as Weather from "./weather.ts";

// The camera: writes what this client sees as the world stream (`src/World.ts`) to
// `<game directory>/minekube/world/stream.ndjson`, for the daemon to pass to browsers. Sections go
// out nearest first, as many as a few milliseconds of each tick allow, and again whenever the
// client draws them again; the view every tick it moves; light and fog when they change; entities
// and block entities every tick they change (`entities.ts`).
// Everything it reports, the client works out with its own code.
const Files = Java.type("java.nio.file.Files");
const StandardOpenOption = Java.type("java.nio.file.StandardOpenOption");
const BlockPos = Java.type("net.minecraft.core.BlockPos");
const Direction = Java.type("net.minecraft.core.Direction");
const Block = Java.type("net.minecraft.world.level.block.Block");
const LightLayer = Java.type("net.minecraft.world.level.LightLayer");
const SectionPos = Java.type("net.minecraft.core.SectionPos");
const ChunkStatus = Java.type("net.minecraft.world.level.chunk.status.ChunkStatus");
const SharedConstants = Java.type("net.minecraft.SharedConstants");
const ChunkTrackingView = Java.type("net.minecraft.server.level.ChunkTrackingView");

/** Milliseconds of each tick the camera may spend on sections, so the client keeps its frame rate. */
const budget = 4;

const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
const directions = Direction.values();

const matrix = (value: $org.joml.Matrix4f) => {
  const out: Array<number> = [];
  for (let column = 0; column < 4; column++) for (let row = 0; row < 4; row++) out.push(value.get(column, row));
  return out;
};
const vector3 = (vector: $org.joml.Vector3fc) => [vector.x(), vector.y(), vector.z()] as const;
const encode = Schema.encodeEffect(World.FrameJson);
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null;
/** `value` with every number in 255ths: what the browser can tell apart. */
const rounded = (value: unknown): unknown =>
  typeof value === "number" ? Math.round(value * 255)
    : Array.isArray(value) ? Array.map(value, rounded)
    : isRecord(value) ? Record.map(value, rounded)
    : value;
/** A section's position from its key, `x,y,z`. */
const position = (key: string): readonly [number, number, number] => {
  const [x, y, z] = Array.map(String.split(key, ","), Number);
  return [x, y, z];
};

export default Client.make(Effect.gen(function* () {
  const { minecraft, host } = yield* MinecraftClient;
  const directory = minecraft.gameDirectory.toPath().resolve("minekube/world");
  yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
  const writer = yield* Jvm.acquire(Files, (files) =>
    files.newBufferedWriter(directory.resolve("stream.ndjson"), StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE));
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  // Frames of the current tick, written together at its end.
  const frames: Array<World.Frame> = [];
  const write = (frame: World.Frame) => frames.push(frame);

  // Block states by number, in order of first appearance.
  let numbers = new Map<unknown, number>();
  let tinted = new Map<unknown, number>();
  let pending: Array<World.StateFacts> = [];
  const entities = yield* Effect.acquireRelease(Effect.sync(() => Entities.make(minecraft)), (made) => Effect.sync(() => made.close()));
  const animations = Animations.make(minecraft);
  const fluids = Fluids.make(minecraft);
  const colors = minecraft.getBlockColors();
  const number = (state: $net.minecraft.world.level.block.state.BlockState, level: $net.minecraft.client.multiplayer.ClientLevel, pos: $net.minecraft.core.BlockPos) => {
    let known = numbers.get(state);
    if (known === undefined) {
      known = numbers.size;
      numbers.set(state, known);
      tinted.set(state, colors.getTintSources(state).size());
      const fluid = fluids.facts(state);
      pending.push({
        state: globalThis.String(state),
        lightEmission: state.getLightEmission(),
        emissiveRendering: state.emissiveRendering(),
        solidRender: state.isSolidRender(),
        lightPermeable: state.isLightPermeable(),
        shadeBrightness: state.getShadeBrightness(level, pos),
        fullBlock: state.isCollisionShapeFullBlock(level, pos),
        ...(fluid === undefined ? {} : { fluid }),
      });
    }
    return known;
  };

  /**
   * One light layer of a section, 4 bits per block, from the client's own light storage; block by
   * block through the level only where it keeps no layer for the section.
   */
  const lightLayer = (level: $net.minecraft.client.multiplayer.ClientLevel, layer: $net.minecraft.world.level.LightLayer, sx: number, sy: number, sz: number, out: Uint8Array, shift: number) => {
    const data = level.getLightEngine().getLayerListener(layer).getDataLayerData(SectionPos.of(sx, sy, sz));
    if (data !== null && data.isDefinitelyHomogenous()) {
      const value = data.get(0, 0, 0) << shift;
      for (let at = 0; at < 4096; at++) out[at] |= value;
    } else if (data !== null) {
      const bytes = data.getData();
      for (let at = 0; at < 4096; at++) out[at] |= ((((bytes[at >> 1] & 0xff) >> ((at & 1) * 4)) & 15) << shift);
    } else {
      const pos = new BlockPos.MutableBlockPos();
      for (let at = 0; at < 4096; at++) out[at] |= level.getBrightness(layer, pos.set(sx * 16 + (at & 15), sy * 16 + (at >> 8), sz * 16 + ((at >> 4) & 15))) << shift;
    }
  };

  const section = (level: $net.minecraft.client.multiplayer.ClientLevel, sx: number, sy: number, sz: number): World.Section | undefined => {
    const chunk = level.getChunkSource().getChunk(sx, sz, ChunkStatus.FULL, false);
    if (chunk === null) return undefined;
    const index = level.getSectionIndexFromSectionY(sy);
    const sections = chunk.getSections();
    if (index < 0 || index >= sections.length) return undefined;
    const states = sections[index];
    const blocks = new Uint16Array(4096);
    const faces = new Uint8Array(4096);
    const light = new Uint8Array(4096);
    const tints: Array<Array<number>> = [];
    const offsets: Array<Array<number>> = [];
    const fluidBytes = new DataView(new ArrayBuffer(Fluids.size * 4096));
    let fluidCount = 0;
    const blockEntities = Array.filter(chunk.getBlockEntities().values(), (blockEntity) => blockEntity.getBlockPos().getY() >> 4 === sy);
    entities.section(key(sx, sy, sz), blockEntities);
    const pos = new BlockPos.MutableBlockPos();
    const neighbor = new BlockPos.MutableBlockPos();
    const air = states.hasOnlyAir();
    lightLayer(level, LightLayer.SKY, sx, sy, sz, light, 4);
    lightLayer(level, LightLayer.BLOCK, sx, sy, sz, light, 0);
    for (let y = 0; y < 16; y++) {
      for (let z = 0; z < 16; z++) {
        for (let x = 0; x < 16; x++) {
          const at = (y * 16 + z) * 16 + x;
          if (air) continue;
          pos.set(sx * 16 + x, sy * 16 + y, sz * 16 + z);
          const state = states.getBlockState(x, y, z);
          blocks[at] = number(state, level, pos);
          if (state.isAir()) continue;
          let mask = 0;
          for (let d = 0; d < 6; d++) {
            const direction = directions[d];
            const nx = x + direction.getStepX(), ny = y + direction.getStepY(), nz = z + direction.getStepZ();
            const other = nx >= 0 && nx < 16 && ny >= 0 && ny < 16 && nz >= 0 && nz < 16
              ? states.getBlockState(nx, ny, nz)
              : level.getBlockState(neighbor.setWithOffset(pos, direction));
            if (Block.shouldRenderFace(state, other, direction)) mask |= 1 << d;
          }
          faces[at] = mask;
          const tintCount = tinted.get(state) ?? 0;
          if (tintCount > 0) {
            const sources = colors.getTintSources(state);
            tints.push([at, ...Array.makeBy(tintCount, (tint) => sources.get(tint).colorInWorld(state, level, pos))]);
          }
          if (!state.getFluidState().isEmpty() && fluids.write(level, pos, state, at, fluidBytes, fluidCount * Fluids.size)) fluidCount++;
          if (state.hasOffsetFunction()) {
            const offset = state.getOffset(pos);
            offsets.push([at, offset.x, offset.y, offset.z]);
          }
        }
      }
    }
    return World.Section.make({ x: sx, y: sy, z: sz, blocks: World.compact(new Uint8Array(blocks.buffer), 2), faces: World.compact(faces), light: World.compact(light), tints, offsets,
      ...(fluidCount === 0 ? {} : { fluids: new Uint8Array(fluidBytes.buffer, 0, fluidCount * Fluids.size).slice() }),
    });
  };

  // Waiting for a world, then following it.
  /** Sections sent, with the highest block light in each. */
  const sent = new Map<string, number>();
  /** Sections in the render distance nearest first, from the camera's section `around`. */
  let wanted: Array<readonly [number, number, number]> = [];
  let around = "";
  let age = 0;
  const dirty = new Set<string>();
  let lastView: unknown, lastLook: unknown;
  /** The environment as the browser has it. */
  let shown: Environment.Environment | undefined;
  let ticks = 0;
  let lastRate: number | undefined;
  let weather = Weather.make();
  const particles = Particles.make(minecraft);
  /** The world followed: a new one (another dimension, or joining again) starts the stream over. */
  let following: unknown = null;

  // Whatever the client draws again (blocks, light, chunks arriving), the browser gets again.
  yield* Effect.acquireRelease(
    Effect.sync(() => host.onSectionsChanged((sections) => {
      for (let at = 0; at < sections.length; at += 3) {
        const k = key(sections[at], sections[at + 1], sections[at + 2]);
        if (sent.has(k)) dirty.add(k);
      }
    })),
    (subscription) => Effect.sync(() => subscription.close()),
  );

  const tick = () => {
    const level = minecraft.level;
    const state = minecraft.gameRenderer.gameRenderState();
    const camera = state.levelRenderState.cameraRenderState;
    // Not in a world, or the client has not placed its camera in it yet.
    if (level === null || !camera.initialized) return;
    if (level !== following) {
      following = level;
      sent.clear();
      dirty.clear();
      wanted = [];
      around = "";
      lastView = undefined;
      lastLook = undefined;
      shown = undefined;
      // The browser forgets every state and model with the world.
      numbers = new Map();
      tinted = new Map();
      pending = [];
      entities.clear();
      animations.clear();
      weather = Weather.make();
      particles.clear();
      lastRate = undefined;
      write(World.Hello.make({ version: globalThis.String(SharedConstants.getCurrentVersion().name()), dimension: globalThis.String(level.dimension().identifier()), minY: level.getMinY(), height: level.getHeight() }));
    }

    const view = {
      position: [camera.pos.x, camera.pos.y, camera.pos.z] as const,
      yaw: camera.yRot,
      pitch: camera.xRot,
      projection: matrix(camera.projectionMatrix),
      viewRotation: matrix(camera.viewRotationMatrix),
    };
    if (!Equal.equals(view, lastView) && Array.every(view.projection, (value) => Number.isFinite(value))) {
      lastView = view;
      write(World.View.make({ ...view, time: now() }));
    }

    const lightmap = state.lightmapRenderState;
    const fog = camera.fogData;
    const lighting = level.cardinalLighting();
    const environment: Environment.Environment = {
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
      lights: Entities.lights(level),
      globals: { glintAlpha: minecraft.gameRenderer.gameRenderState().optionsRenderState.glintStrength },
      sky: sky(minecraft),
      clouds: clouds(minecraft),
    };
    // What the browser draws with: the lightmap texels of the block light levels in the sections
    // sent (the flicker of block light changes every tick, but only where there is block light),
    // the fog, the shades and the sky, to 1/255.
    let blockLight = 0;
    for (const highest of sent.values()) blockLight = Math.max(blockLight, highest);
    const texels = Environment.lightmap(environment.lightmap).filter((_, at) => ((at >> 2) & 15) <= blockLight);
    // Angles of the sun, moon and stars to a twentieth of a degree: the sun moves less than a pixel.
    const { sunAngle, moonAngle, starAngle, ...skyRest } = environment.sky;
    const angles = Array.map([sunAngle, moonAngle, starAngle], (angle) => Math.round((angle * 180 * 20) / Math.PI));
    const look = [Array.fromIterable(texels), rounded([environment.fog, environment.shades, environment.lights, environment.globals, skyRest, environment.clouds]), angles];
    if (!Equal.equals(look, lastLook)) {
      lastLook = look;
      write(World.Look.make({ change: Environment.change(shown, environment) }));
      shown = environment;
    }

    // Changed sections first, then new ones nearest to the camera, within the render distance as
    // the client draws it (`SectionOcclusionGraph.isInViewDistance`: corners of the square cut off).
    const center = camera.blockPos;
    const cx = center.getX() >> 4, cy = center.getY() >> 4, cz = center.getZ() >> 4;
    const radius = minecraft.options.getEffectiveRenderDistance();
    const inView = (x: number, z: number) => ChunkTrackingView.isInViewDistance(cx, cz, radius, x, z);
    // Again when the camera enters another section, and every two seconds for chunks that arrived.
    if (key(cx, cy, cz) !== around || age++ >= 40) {
      around = key(cx, cy, cz);
      age = 0;
      const found: Array<readonly [number, number, number, number]> = [];
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (!inView(cx + dx, cz + dz) || level.getChunkSource().getChunk(cx + dx, cz + dz, ChunkStatus.FULL, false) === null) continue;
          for (let sy = level.getMinSectionY(); sy <= level.getMaxSectionY(); sy++) {
            if (sent.has(key(cx + dx, sy, cz + dz))) continue;
            found.push([cx + dx, sy, cz + dz, dx * dx + dz * dz + (sy - cy) * (sy - cy)]);
          }
        }
      }
      found.sort((a, b) => a[3] - b[3]);
      wanted = Array.map(found, ([x, y, z]) => [x, y, z] as const);
      // Sections the client let go of, or that left the render distance.
      for (const k of sent.keys()) {
        const [x, y, z] = position(k);
        if (inView(x, z) && level.getChunkSource().getChunk(x, z, ChunkStatus.FULL, false) !== null) continue;
        sent.delete(k);
        dirty.delete(k);
        entities.unload(k);
        write(World.Unload.make({ x, y, z }));
      }
    }
    const queue: Array<readonly [number, number, number]> = [];
    for (const k of dirty) queue.push(position(k));
    queue.push(...wanted);
    const started = now();
    for (const [x, y, z] of queue) {
      if (now() - started >= budget) break;
      const k = key(x, y, z);
      dirty.delete(k);
      const encoded = section(level, x, y, z);
      if (encoded === undefined) continue;
      if (pending.length > 0) write(World.States.make({ states: pending.splice(0) }));
      write(encoded);
      let highest = 0;
      for (const value of encoded.light) highest = Math.max(highest, value & 15);
      sent.set(k, highest);
    }
    wanted = Array.filter(wanted, ([x, y, z]) => !sent.has(key(x, y, z)));
    for (const frame of entities.tick(level, camera, now(), (pos) => sent.has(key(pos.getX() >> 4, pos.getY() >> 4, pos.getZ() >> 4)))) write(frame);
    for (const frame of animations.tick(now())) write(frame);
    const particleFrame = particles.tick(now());
    if (particleFrame !== undefined) write(particleFrame);
    const weatherFrame = weather.tick(minecraft);
    if (weatherFrame !== undefined) write(weatherFrame);
    // The game time, and how fast it goes on: clouds move with it.
    const tickRate = level.tickRateManager();
    const rate = tickRate.runsNormally() ? tickRate.tickrate() / 1000 : 0;
    if (ticks++ % 20 === 0 || rate !== lastRate) write(World.Tick.make({ gameTime: level.getGameTime(), dayTime: level.getOverworldClockTime(), time: now(), rate }));
    lastRate = rate;
  };
  // Every tick: what changed, then the lines to the file.
  return yield* Effect.gen(function* () {
    yield* Effect.sync(tick);
    for (const frame of frames.splice(0)) {
      const line = yield* encode(frame);
      yield* Jvm.attempt(writer, (out) => out.write(`${line}\n`));
    }
    yield* Jvm.attempt(writer, (out) => out.flush());
  }).pipe(Effect.repeat(Schedule.spaced("50 millis")));
}));
