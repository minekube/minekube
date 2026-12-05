import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import * as Environment from "./Environment.ts";
import * as Snapshot from "./Snapshot.ts";
import * as World from "./World.ts";

const line = (frame: World.Frame) => Schema.encodeSync(World.FrameJson)(frame);
const section = (x: number, block: number) =>
  World.Section.make({ x, y: 0, z: 0, blocks: new Uint8Array([block, 0]), faces: new Uint8Array([63]), light: new Uint8Array([0xf0]), tints: [], offsets: [] });
const facts = (state: string): World.StateFacts => ({ state, lightEmission: 0, emissiveRendering: false, solidRender: true, lightPermeable: false, shadeBrightness: 0.2, fullBlock: true });
const model = (parts: number): World.Model => ({ parts: Array.from({ length: parts }, (_, index) => ({ parent: index - 1, pose: [0, 0, 0, 0, 0, 0, 1, 1, 1], faces: new Uint8Array(92) })) });
const entity = (id: string, x: number): World.Entity => ({
  id,
  position: [x, 64, 0],
  submits: [{ model: 0, renderType: 0, pose: Array(16).fill(0), normal: Array(9).fill(0), light: 0, overlay: -1, tint: -1, poses: [], hidden: [], skipped: [] }],
});
const renderType: World.RenderType = {
  name: "entity_cutout", texture: "minecraft:textures/entity/pig/pig_temperate.png", shader: "minecraft:core/entity", defines: { ALPHA_CUTOUT: "0.1" }, flags: ["PER_FACE_LIGHTING"],
  cull: false, blend: null, depthTest: "GREATER_THAN_OR_EQUAL", depthWrite: true, depthBias: [0, 0], lightmap: true, overlay: true, layering: Array(16).fill(0),
};
const view = (time: number) => World.View.make({ time, position: [time, 64, 0], yaw: 0, pitch: 0, projection: Array(16).fill(1), viewRotation: Array(16).fill(0) });

/** What a viewer ends up with after reading `lines`: the world as Terrain keeps it. */
const read = (lines: ReadonlyArray<string>) => {
  let states: Array<string> = [];
  let sprites: Array<string> = [];
  let models: Array<number> = [];
  const sections = new Map<string, World.Section>();
  const entities = new Map<string, number>();
  let environment = Environment.noon;
  let last: World.View | undefined;
  for (const frame of lines.map((text) => Schema.decodeSync(World.FrameJson)(text))) {
    if (frame._tag === "Hello") {
      states = [];
      sprites = [];
      models = [];
      sections.clear();
      entities.clear();
    } else if (frame._tag === "Models") models.push(...frame.models.map((model) => model.parts.length));
    else if (frame._tag === "Entities") {
      for (const { id, position } of frame.entities) entities.set(id, position[0]);
      for (const id of frame.removed) entities.delete(id);
    } else if (frame._tag === "States") states.push(...frame.states.map((state) => state.state));
    else if (frame._tag === "Section") sections.set(`${frame.x}`, frame);
    else if (frame._tag === "Unload") sections.delete(`${frame.x}`);
    else if (frame._tag === "Look") environment = Environment.apply(environment, frame.change);
    else if (frame._tag === "View") last = frame;
    else if (frame._tag === "Particles") sprites.push(...(frame.sprites ?? []));
  }
  return { states, sprites, models, entities: [...entities].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), sections: [...sections.entries()].map(([x, s]) => [x, Array.from(s.blocks)]), environment, view: last?.time };
};

describe("Snapshot", () => {
  test("a late viewer ends up where one who read everything is", () => {
    const dusk = { ...Environment.noon, lightmap: { ...Environment.noon.lightmap, skyFactor: 0.5 } };
    const stream = [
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
    ].map(line);
    const snapshot = Snapshot.make();
    for (const text of stream) snapshot.add(text);
    expect(snapshot.lines().length).toBeLessThan(stream.length);
    expect(read(snapshot.lines())).toEqual(read(stream));
    expect(read(snapshot.lines()).entities).toEqual([["b1,2,3", 1], ["e2", 5]]);
    expect(read(snapshot.lines()).models).toEqual([3, 2]);
    expect(read(snapshot.lines()).sprites).toEqual(["minecraft:textures/atlas/particles.png minecraft:splash_0", "minecraft:textures/atlas/blocks.png minecraft:block/stone"]);
    expect(read(snapshot.lines()).environment.lightmap).toEqual({ ...dusk.lightmap, blockFactor: 1.4 });
  });

  test("has nothing before the first Hello", () => {
    expect(Snapshot.make().lines()).toEqual([]);
  });
});
