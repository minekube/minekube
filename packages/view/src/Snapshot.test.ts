import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import * as Environment from "./Environment.ts";
import * as Snapshot from "./Snapshot.ts";
import * as World from "./World.ts";

const line = (frame: World.Frame) => Schema.encodeSync(World.FrameJson)(frame);
const section = (x: number, block: number) =>
  World.Section.make({ x, y: 0, z: 0, blocks: new Uint8Array([block, 0]), faces: new Uint8Array([63]), light: new Uint8Array([0xf0]), tints: [], offsets: [] });
const facts = (state: string): World.StateFacts => ({ state, lightEmission: 0, emissiveRendering: false, solidRender: true, lightPermeable: false, shadeBrightness: 0.2, fullBlock: true });
const view = (time: number) => World.View.make({ time, position: [time, 64, 0], yaw: 0, pitch: 0, projection: Array(16).fill(1), viewRotation: Array(16).fill(0) });

/** What a viewer ends up with after reading `lines`: the world as Terrain keeps it. */
const read = (lines: ReadonlyArray<string>) => {
  let states: Array<string> = [];
  const sections = new Map<string, World.Section>();
  let environment = Environment.noon;
  let last: World.View | undefined;
  for (const frame of lines.map((text) => Schema.decodeUnknownSync(World.FrameJson)(text))) {
    if (frame._tag === "Hello") {
      states = [];
      sections.clear();
    } else if (frame._tag === "States") states.push(...frame.states.map((state) => state.state));
    else if (frame._tag === "Section") sections.set(`${frame.x}`, frame);
    else if (frame._tag === "Unload") sections.delete(`${frame.x}`);
    else if (frame._tag === "Look") environment = Environment.apply(environment, frame.change);
    else if (frame._tag === "View") last = frame;
  }
  return { states, sections: [...sections.entries()].map(([x, s]) => [x, Array.from(s.blocks)]), environment, view: last?.time };
};

describe("Snapshot", () => {
  test("a late viewer ends up where one who read everything is", () => {
    const dusk = { ...Environment.noon, lightmap: { ...Environment.noon.lightmap, skyFactor: 0.5 } };
    const stream = [
      World.Hello.make({ version: "26.3", dimension: "minecraft:the_nether", minY: 0, height: 256 }),
      section(9, 0),
      World.Hello.make({ version: "26.3", dimension: "minecraft:overworld", minY: -64, height: 384 }),
      World.States.make({ states: [facts("air"), facts("stone")] }),
      section(0, 1),
      section(1, 1),
      World.Look.make({ change: Environment.change(undefined, Environment.noon) }),
      view(1),
      World.States.make({ states: [facts("dirt")] }),
      section(0, 2),
      World.Unload.make({ x: 1, y: 0, z: 0 }),
      section(2, 0),
      World.Look.make({ change: Environment.change(Environment.noon, dusk) }),
      World.Look.make({ change: { lightmap: { blockFactor: 1.4 } } }),
      view(2),
      World.Tick.make({ gameTime: 20, dayTime: 1000 }),
    ].map(line);
    const snapshot = Snapshot.make();
    for (const text of stream) snapshot.add(text);
    expect(snapshot.lines().length).toBeLessThan(stream.length);
    expect(read(snapshot.lines())).toEqual(read(stream));
    expect(read(snapshot.lines()).environment.lightmap).toEqual({ ...dusk.lightmap, blockFactor: 1.4 });
  });

  test("has nothing before the first Hello", () => {
    expect(Snapshot.make().lines()).toEqual([]);
  });
});
