import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import * as Environment from "./Environment.ts";
import * as Snapshot from "./Snapshot.ts";
import * as World from "./World.ts";

const line = Schema.encodeEffect(World.FrameJson);
const decodeFrame = Schema.decodeEffect(World.FrameJson);
const section = (x: number, block: number) =>
  World.Section.make({ x, y: 0, z: 0, blocks: new Uint8Array([block, 0]), faces: new Uint8Array([63]), light: new Uint8Array([0xf0]), tints: [], offsets: [] });
const facts = (state: string): World.StateFacts => ({ state, lightEmission: 0, emissiveRendering: false, solidRender: true, lightPermeable: false, shadeBrightness: 0.2, fullBlock: true });
const model = (parts: number): World.Model => ({ parts: Array.makeBy(parts, (index) => ({ parent: index - 1, pose: [0, 0, 0, 0, 0, 0, 1, 1, 1], faces: new Uint8Array(92) })) });
const entity = (id: string, x: number): World.Entity => ({
  id,
  position: [x, 64, 0],
  submits: [{ model: 0, renderType: 0, pose: Array.replicate(0, 16), normal: Array.replicate(0, 9), light: 0, overlay: -1, tint: -1, poses: [], hidden: [], skipped: [] }],
});
const renderType: World.RenderType = {
  name: "entity_cutout", texture: "minecraft:textures/entity/pig/pig_temperate.png", shader: "minecraft:core/entity", defines: { ALPHA_CUTOUT: "0.1" }, flags: ["PER_FACE_LIGHTING"],
  cull: false, blend: null, depthTest: "GREATER_THAN_OR_EQUAL", depthWrite: true, depthBias: [0, 0], lightmap: true, overlay: true, layering: Array.replicate(0, 16),
};
const view = (time: number) => World.View.make({ time, position: [time, 64, 0], yaw: 0, pitch: 0, projection: Array.replicate(1, 16), viewRotation: Array.replicate(0, 16) });

/** What a viewer ends up with after reading `lines`: the world as Terrain keeps it. */
const read = (lines: ReadonlyArray<string>) => Effect.gen(function* () {
  let states: Array<string> = [];
  let sprites: Array<string> = [];
  let models: Array<number> = [];
  const sections = new Map<string, World.Section>();
  const entities = new Map<string, number>();
  let environment = Environment.noon;
  let last: World.View | undefined;
  for (const text of lines) {
    const frame = yield* decodeFrame(text);
    if (frame._tag === "Hello") {
      states = [];
      sprites = [];
      models = [];
      sections.clear();
      entities.clear();
    } else if (frame._tag === "Models") models.push(...Array.map(frame.models, (model) => model.parts.length));
    else if (frame._tag === "Entities") {
      for (const { id, position } of frame.entities) entities.set(id, position[0]);
      for (const id of frame.removed) entities.delete(id);
    } else if (frame._tag === "States") states.push(...Array.map(frame.states, (state) => state.state));
    else if (frame._tag === "Section") sections.set(`${frame.x}`, frame);
    else if (frame._tag === "Unload") sections.delete(`${frame.x}`);
    else if (frame._tag === "Look") environment = Environment.apply(environment, frame.change);
    else if (frame._tag === "View") last = frame;
    else if (frame._tag === "Particles") sprites.push(...(frame.sprites ?? []));
  }
  return { states, sprites, models, entities: [...entities].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), sections: Array.map(Array.fromIterable(sections), ([x, s]) => [x, Array.fromIterable(s.blocks)]), environment, view: last?.time };
});

describe("Snapshot", () => {
  test("a late viewer ends up where one who read everything is", () =>
    Effect.runPromise(Effect.gen(function* () {
    const dusk = { ...Environment.noon, lightmap: { ...Environment.noon.lightmap, skyFactor: 0.5 } };
    const frames: ReadonlyArray<World.Frame> = [
      World.Hello.make({ version: "26.3", dimension: "minecraft:the_nether", minY: 0, height: 256 }),
      section(9, 0),
      World.Hello.make({ version: "26.3", dimension: "minecraft:overworld", minY: -64, height: 384 }),
      World.Models.make({ models: [model(1)], renderTypes: [renderType] }),
      World.Entities.make({ time: 1, entities: [entity("e1", 0)], removed: [] }),
      World.Particles.make({ time: 1, eye: [0, 0, 0], sprites: ["minecraft:textures/atlas/particles.png minecraft:flame"], particles: new Uint8Array(56) }),
      World.Hello.make({ version: "26.3", dimension: "minecraft:overworld", minY: -64, height: 384 }),
      World.States.make({ states: [facts("air"), facts("stone")] }),
      World.Models.make({ models: [model(3)], renderTypes: [renderType] }),
      World.Entities.make({ time: 2, entities: [entity("e2", 0), entity("e3", 0)], removed: [] }),
      section(0, 1),
      section(1, 1),
      World.Look.make({ change: Environment.change(undefined, Environment.noon) }),
      view(1),
      World.States.make({ states: [facts("dirt")] }),
      World.Models.make({ models: [model(2)], renderTypes: [] }),
      World.Entities.make({ time: 3, entities: [entity("e2", 5), entity("b1,2,3", 1)], removed: ["e3"] }),
      section(0, 2),
      World.Unload.make({ x: 1, y: 0, z: 0 }),
      section(2, 0),
      World.Look.make({ change: Environment.change(Environment.noon, dusk) }),
      World.Look.make({ change: { lightmap: { blockFactor: 1.4 } } }),
      view(2),
      World.Particles.make({ time: 3, eye: [0, 0, 0], sprites: ["minecraft:textures/atlas/particles.png minecraft:splash_0"], particles: new Uint8Array(56) }),
      World.Particles.make({ time: 4, eye: [0, 0, 0], sprites: ["minecraft:textures/atlas/blocks.png minecraft:block/stone"], particles: new Uint8Array(112) }),
      World.Tick.make({ gameTime: 20, dayTime: 1000 }),
    ];
    const stream = yield* Effect.forEach(frames, (frame) => line(frame), { concurrency: 1 });
    const snapshot = Snapshot.make();
    for (const text of stream) yield* snapshot.add(text);
    const lines = yield* snapshot.lines;
    expect(lines.length).toBeLessThan(stream.length);
    const late = yield* read(lines);
    const full = yield* read(stream);
    expect(late).toEqual(full);
    expect(late.entities).toEqual([["b1,2,3", 1], ["e2", 5]]);
    expect(late.models).toEqual([3, 2]);
    expect(late.sprites).toEqual(["minecraft:textures/atlas/particles.png minecraft:splash_0", "minecraft:textures/atlas/blocks.png minecraft:block/stone"]);
    expect(late.environment.lightmap).toEqual({ ...dusk.lightmap, blockFactor: 1.4 });
  })));

  test("has nothing before the first Hello", () =>
    Effect.runPromise(Effect.gen(function* () {
      const lines = yield* Snapshot.make().lines;
      expect(lines).toEqual([]);
    })));
});
