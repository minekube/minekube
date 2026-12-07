import { describe, expect, test } from "bun:test";
import { Array, Effect, Order, Schema, String } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as Block from "./Block.ts";
import * as Host from "./Host.ts";
import * as Material from "./Material.ts";
import * as Raster from "./Raster.ts";
import * as Shapes from "./Shapes.ts";
import * as World from "./World.ts";

// The world host against a fake platform that records each commit's changed sections: what a view places, how
// regions turn it, how later shapes paint over earlier ones, what a change patches (only the changed sections and
// cells, nothing when nothing changed), what a removed shape gives back, and clicks coming back as messages.

const component = Component.withElements(World.vocabulary);

const alex = World.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

const Message = UiSchema.TaggedEnum({
  Grow: {},
  Turn: {},
  Hide: {},
  Paint: { block: Schema.String },
  Clicked: { x: Schema.Int, y: Schema.Int, z: Schema.Int },
  Tick: {},
});

const Model = Schema.Struct({ size: Schema.Int, turns: Schema.Int, shown: Schema.Boolean, floor: Schema.String, clicks: Schema.Array(World.Vec3), ticks: Schema.Int });

/** A pavilion: a floor, a pillar painted over it, stairs in a turned region, a glass box only where air is. */
const pavilion = <M>(h: World.H<M>, turns: number) =>
  h.region.at(10, 64, 10).turn(turns).children(
    h.block.at(1, 1, 0).block(Block.of("minecraft:oak_stairs", { facing: "north", half: "bottom" })),
    h.box.from(2, 1, 0).to(2, 1, 0).block("minecraft:oak_log"),
  );

const Demo = component({ name: "Demo", model: Model, message: Message }).make({
  init: () => ({ size: 4, turns: 0, shown: true, floor: "minecraft:stone", clicks: [], ticks: 0 }),
  update: {
    Grow: ($) => $.evolve({ size: $.model.size + 1 }),
    Turn: ($) => $.evolve({ turns: $.model.turns + 1 }),
    Hide: ($) => $.evolve({ shown: false }),
    Paint: ($, { block }) => $.evolve({ floor: block }),
    Clicked: ($, { x, y, z }) => $.evolve({ clicks: [...$.model.clicks, { x, y, z }] }),
    Tick: ($) => $.evolve({ ticks: $.model.ticks + 1 }),
  },
  view: (h, model) =>
    h.region(
      h.box.from(0, 63, 0).to(model.size - 1, 63, model.size - 1).block(Block.of(model.floor === "minecraft:dirt" ? "minecraft:dirt" : "minecraft:stone"))
        .on("click", ({ position: { x, y, z } }) => Message.Clicked({ x, y, z })),
      model.shown && h.box.from(1, 63, 1).to(1, 66, 1).block("minecraft:quartz_pillar").key("pillar"),
      h.lazy(pavilion, model.turns),
      h.replace.air().children(h.box.from(0, 64, 0).to(3, 64, 3).block("minecraft:glass")),
    ),
});

/** Mounts the demo on a world host whose commits go to `commits`, then runs `steps`. */
const run = <A, E>(steps: (root: Renderer.Root<typeof Model.Type, typeof Message.Type, {}>, world: Host.WorldHost, commits: Host.SectionChange[][]) => Effect.Effect<A, E>) => {
  const commits: Host.SectionChange[][] = [];
  const world = Host.make((changes) => commits.push([...changes]));
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const root = yield* Renderer.mount(Demo, {}, world.container);
    yield* settle;
    return yield* steps(root, world, commits);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the demo, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(world.host)))));
};

const settle = Effect.sleep("5 millis");

const send = (root: { readonly send: (message: typeof Message.Type) => void }, message: typeof Message.Type) =>
  Effect.andThen(Effect.sync(() => root.send(message)), settle);

const at = (world: Host.WorldHost, x: number, y: number, z: number) => Block.keyOf(world.blockAt(x, y, z));

const changedCount = (changes: ReadonlyArray<Host.SectionChange>) => Array.reduce(changes, 0, (sum, change) => sum + change.changed.length);

describe("World host", () => {
  test("places each shape, later siblings over earlier ones, a replace only where air was", () =>
    run((_root, world, commits) =>
      Effect.sync(() => {
        expect(commits.length).toBe(1);
        expect(at(world, 0, 63, 0)).toBe("minecraft:stone");
        // The pillar comes after the floor and paints over it.
        expect(at(world, 1, 63, 1)).toBe("minecraft:quartz_pillar");
        expect(at(world, 1, 64, 1)).toBe("minecraft:quartz_pillar");
        // The glass fills the layer above the floor around the pillar, not where it stands.
        expect(at(world, 0, 64, 0)).toBe("minecraft:glass");
        expect(at(world, 3, 64, 3)).toBe("minecraft:glass");
        expect(at(world, 4, 64, 4)).toBe("minecraft:air");
        expect(at(world, 11, 65, 10)).toBe("minecraft:oak_stairs[facing=north,half=bottom]");
      })));

  test("turns what a region holds, block states with it", () =>
    run((root, world) =>
      Effect.gen(function* () {
        yield* send(root, Message.Turn());
        // A quarter turn clockwise takes +x to +z, and a stair facing north to one facing east.
        expect(at(world, 11, 65, 10)).toBe("minecraft:air");
        expect(at(world, 10, 65, 11)).toBe("minecraft:oak_stairs[facing=east,half=bottom]");
        expect(at(world, 10, 65, 12)).toBe("minecraft:oak_log");
        yield* send(root, Message.Turn());
        expect(at(world, 9, 65, 10)).toBe("minecraft:oak_stairs[facing=south,half=bottom]");
      })));

  test("patches only the changed cells, and nothing when nothing changed", () =>
    run((root, world, commits) =>
      Effect.gen(function* () {
        yield* send(root, Message.Grow());
        // The floor grows by a row and a column: 9 blocks, in the one section it is in. The glass above it does not
        // grow, its box is the same.
        expect(commits.length).toBe(2);
        expect(changedCount(commits[1] ?? [])).toBe(9);
        expect(world.stats().rasterized).toBe(1);
        yield* send(root, Message.Tick());
        yield* send(root, Message.Tick());
        expect(commits.length).toBe(2);
        yield* send(root, Message.Paint({ block: "minecraft:dirt" }));
        // The floor is 5 by 5, its blocks under the pillar painted over: 24 blocks change.
        expect(changedCount(commits[2] ?? [])).toBe(24);
      })));

  test("gives back what was under a removed shape", () =>
    run((root, world, commits) =>
      Effect.gen(function* () {
        yield* send(root, Message.Hide());
        expect(at(world, 1, 63, 1)).toBe("minecraft:stone");
        // The glass's mask follows what is below it now: where the pillar stood above the floor, glass.
        expect(at(world, 1, 64, 1)).toBe("minecraft:glass");
        expect(at(world, 1, 65, 1)).toBe("minecraft:air");
        expect(changedCount(commits[1] ?? [])).toBe(4);
      })));

  test("a removed shape gives back the base, and a base the platform made is taken in without a patch", () => {
    const commits: Host.SectionChange[][] = [];
    const key = Raster.keyOfBlock(1, 65, 1);
    const bases = new Map<number, Uint16Array>();
    const world = Host.make((changes) => commits.push([...changes]), { base: (at) => bases.get(at) });
    return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const root = yield* Renderer.mount(Demo, {}, world.container);
      yield* settle;
      // Cells nothing places are none, so a platform keeps what it has there.
      expect(world.section(key)?.[Raster.cellOf(5, 65, 5)]).toBe(Block.none);
      const before = world.section(key);
      // A generator made the section: dirt where the pillar stands. Taking it in sends nothing.
      const base = new Uint16Array(Raster.cells);
      base[Raster.cellOf(1, 65, 1)] = Block.intern("minecraft:dirt");
      bases.set(key, base);
      world.rebase(key);
      expect(commits.length).toBe(1);
      expect(world.section(key)).toBe(before);
      yield* send(root, Message.Hide());
      expect(at(world, 1, 65, 1)).toBe("minecraft:dirt");
      expect(at(world, 1, 66, 1)).toBe("minecraft:air");
      expect(world.section(key)?.[Raster.cellOf(1, 66, 1)]).toBe(Block.none);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- an entry point: the demo, mounted on its own host.
    }).pipe(Effect.provide(Renderer.layer(world.host)))));
  });

  test("a section's array changes only when its blocks do, and the difference of two is the cells that differ", () =>
    run((root, world) =>
      Effect.gen(function* () {
        const key = Raster.keyOfBlock(0, 63, 0);
        const first = world.section(key);
        yield* send(root, Message.Tick());
        expect(world.section(key)).toBe(first);
        yield* send(root, Message.Paint({ block: "minecraft:dirt" }));
        const second = world.section(key);
        expect(second).not.toBe(first);
        // What a generator wrote from `first`, now stale: the floor changed, 16 cells less the one the pillar covers.
        expect(Host.difference(key, first, second)?.changed.length).toBe(15);
        expect(Host.difference(key, second, second)).toBeUndefined();
        expect(Host.difference(key, undefined, second)?.changed.length).toBe(Array.filter(Array.fromIterable(second ?? []), (cell) => cell !== Block.none).length);
      })));

  test("a shape reaching past the world's height places what is within it, and section keys end there", () => {
    const raster = Shapes.rasterize("box", { from: { x: 0, y: 500, z: 0 }, to: { x: 0, y: 520, z: 0 }, block: "minecraft:stone" }, Raster.identity);
    expect(Raster.size(raster)).toBe(Raster.maxY - 500 + 1);
    expect(() => Raster.sectionKey(0, 32, 0)).toThrow(RangeError);
    expect(() => Raster.sectionKey(0, -33, 0)).toThrow(RangeError);
    const world = Host.make(() => {});
    expect(world.blockAt(0, 4000, 0)).toBe(Block.air);
    expect(world.elementAt(0, -4000, 0)).toBeUndefined();
  });

  test("a commit left to work is done a shape or a section at a time, and ends where a commit done at once ends", () => {
    const boxes: ReadonlyArray<readonly [World.Vec3, World.Vec3, string]> = [
      [{ x: 0, y: 60, z: 0 }, { x: 40, y: 62, z: 40 }, "minecraft:stone"],
      [{ x: 4, y: 61, z: 4 }, { x: 20, y: 70, z: 8 }, "minecraft:oak_planks"],
      [{ x: 30, y: 62, z: 30 }, { x: 33, y: 64, z: 33 }, "minecraft:glass"],
    ];
    const draw = (world: Host.WorldHost) =>
      Array.map(boxes, ([from, to, block]) => {
        const node = world.host.createElement("box", { from, to, block });
        world.host.insertBefore(world.container, node, undefined);
        return node;
      });
    const whole = Host.make(() => {});
    const [, planks] = draw(whole);
    whole.host.commit?.();
    if (planks !== undefined) whole.host.setProp(planks, "block", "minecraft:spruce_planks");
    whole.host.commit?.();

    let time = 0;
    let asked = 0;
    const applied: Array<number> = [];
    const sliced = Host.make((changes) => applied.push(changes.length), { clock: () => time++, onWork: () => asked++ });
    const [, slicedPlanks] = draw(sliced);
    sliced.host.commit?.();
    expect(asked).toBe(1);
    expect(applied).toEqual([]);
    expect(at(sliced, 0, 60, 0)).toBe("minecraft:air");
    // A slice of one step, then a commit in the middle of the work: its change is part of what follows.
    expect(sliced.work(1)).toBe(true);
    if (slicedPlanks !== undefined) sliced.host.setProp(slicedPlanks, "block", "minecraft:spruce_planks");
    sliced.host.commit?.();
    let slices = 1;
    while (sliced.work(1)) slices++;
    expect(slices).toBeGreaterThan(5);
    expect(applied.length).toBeGreaterThan(1);
    expect(Array.sort(sliced.sections(), Order.Number)).toEqual(Array.sort(whole.sections(), Order.Number));
    for (const key of whole.sections()) expect(sliced.section(key)).toEqual(whole.section(key));
    expect(at(sliced, 10, 65, 6)).toBe("minecraft:spruce_planks");
  });

  test("sends a click on a block to the shape that shows it", () =>
    run((root, world) =>
      Effect.gen(function* () {
        const click = { player: alex, position: { x: 2, y: 63, z: 3 }, face: "up" as const, hand: "main" as const };
        expect(world.fire(2, 63, 3, "click", click)).toBe(true);
        yield* settle;
        expect(root.model()?.clicks).toEqual([{ x: 2, y: 63, z: 3 }]);
        // The pillar shows its block, and handles no click; nothing around it does.
        expect(world.fire(1, 63, 1, "click", { ...click, position: { x: 1, y: 63, z: 1 } })).toBe(false);
        expect(world.fire(40, 63, 40, "click", click)).toBe(false);
      })));
});

describe("Rasterizing", () => {
  const blocks = (tag: string, props: Readonly<Record<string, unknown>>, transform = Raster.identity) => {
    const out = new Map<string, string>();
    for (const [key, section] of Shapes.rasterize(tag, props, transform)) {
      const [sx, sy, sz] = Raster.sectionOf(key);
      for (let at = 0; at < section.cells.length; at++) {
        const cell = section.cells[at];
        out.set(`${sx * 16 + (cell & 15)},${sy * 16 + (cell >> 8)},${sz * 16 + ((cell >> 4) & 15)}`, Block.keyOf(section.values[at]));
      }
    }
    return out;
  };

  test("boxes: solid, hollow with air inside, walls, edges", () => {
    const from = { x: 0, y: 0, z: 0 }, to = { x: 4, y: 4, z: 4 };
    expect(blocks("box", { from, to, block: "minecraft:stone" }).size).toBe(125);
    const hollow = blocks("box", { from, to, block: "minecraft:stone", fill: "hollow" });
    expect(hollow.get("2,2,2")).toBe("minecraft:air");
    expect(Array.filter(Array.fromIterable(hollow.values()), (state) => state === "minecraft:stone").length).toBe(125 - 27);
    expect(blocks("box", { from, to, block: "minecraft:stone", fill: "walls" }).size).toBe(5 * 16);
    expect(blocks("box", { from, to, block: "minecraft:stone", fill: "edges" }).size).toBe(12 * 3 + 8);
  });

  test("a solid box of one block places what its blocks one by one place, whole sections as one", () => {
    const log = Block.of("minecraft:oak_log", { axis: "x" });
    const transform = { orientation: Block.orientation(1, true), x: -7, y: 3, z: 21 };
    const from = { x: -20, y: -5, z: 3 }, to = { x: 17, y: 40, z: 30 };
    const one = Array.flatMap(Array.range(from.x, to.x), (x) =>
      Array.flatMap(Array.range(from.y, to.y), (y) => Array.map(Array.range(from.z, to.z), (z) => blocks("block", { position: { x, y, z }, block: log }, transform))));
    const expected = new Map(Array.flatMap(one, (placed) => Array.fromIterable(placed)));
    expect(blocks("box", { from, to, block: log }, transform)).toEqual(expected);
    expect(Array.filter(Array.fromIterable(Shapes.rasterize("box", { from, to, block: log }, transform).values()), Raster.isFull).length).toBeGreaterThan(0);
  });

  test("a vault is a smooth half circle: stairs facing out where it steps, slabs on top", () => {
    const vault = blocks("vault", {
      from: { x: 0, y: 0, z: 0 },
      to: { x: 20, y: 0, z: 0 },
      thickness: 1,
      block: "minecraft:cut_copper",
      smoothing: { stairs: "minecraft:cut_copper_stairs", slab: "minecraft:cut_copper_slab" },
      axis: "z",
    });
    // The springing blocks stand on the corners of the footprint, the crown in the middle at the top.
    expect(vault.get("0,0,0")).toBe("minecraft:cut_copper");
    expect(vault.get("20,0,0")).toBe("minecraft:cut_copper");
    expect(vault.has("10,10,0")).toBe(true);
    // Symmetric across the middle, stairs mirrored.
    for (const [position, state] of vault) {
      const [x, y, z] = Array.map(String.split(position, ","), Number);
      const mirrored = vault.get(`${20 - (x ?? 0)},${y},${z}`);
      const sideless = (text: string) => String.replace(String.replace(text, "east", "x"), "west", "x");
      expect(sideless(mirrored ?? "")).toBe(sideless(state));
    }
    const kinds = new Set(Array.map(Array.fromIterable(vault.values()), (state) => Block.parse(state)?.id));
    expect(kinds).toEqual(new Set(["minecraft:cut_copper", "minecraft:cut_copper_stairs", "minecraft:cut_copper_slab"]));
  });

  test("a palette is the same at the same place, and mixes by weight", () => {
    const material = Material.mix([["minecraft:stone_bricks", 6], ["minecraft:cracked_stone_bricks", 3], ["minecraft:mossy_stone_bricks", 1]]);
    const once = blocks("box", { from: { x: 0, y: 0, z: 0 }, to: { x: 39, y: 0, z: 39 }, block: material });
    const again = blocks("box", { from: { x: 0, y: 0, z: 0 }, to: { x: 39, y: 0, z: 39 }, block: material });
    expect(once).toEqual(again);
    const share = (state: string) => Array.filter(Array.fromIterable(once.values()), (value) => value === state).length / 1600;
    expect(share("minecraft:stone_bricks")).toBeGreaterThan(0.5);
    expect(share("minecraft:stone_bricks")).toBeLessThan(0.7);
    expect(share("minecraft:mossy_stone_bricks")).toBeGreaterThan(0.04);
    expect(share("minecraft:mossy_stone_bricks")).toBeLessThan(0.17);
    const graded = blocks("box", { from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 19, z: 0 }, block: Material.gradient("y", [[0, "minecraft:andesite"], [0.5, "minecraft:stone_bricks"]], { dither: 0 }) });
    expect(graded.get("0,0,0")).toBe("minecraft:andesite");
    expect(graded.get("0,19,0")).toBe("minecraft:stone_bricks");
  });

  test("a mirror and a turn take facing, axis, sides and shapes with them", () => {
    const stair = Block.intern(Block.of("minecraft:oak_stairs", { facing: "east", shape: "inner_left" }));
    expect(Block.keyOf(Block.turnState(Block.orientation(0, true), stair))).toBe("minecraft:oak_stairs[facing=west,shape=inner_right]");
    expect(Block.keyOf(Block.turnState(Block.orientation(1, false), Block.intern(Block.of("minecraft:oak_log", { axis: "x" }))))).toBe("minecraft:oak_log[axis=z]");
    expect(Block.keyOf(Block.turnState(Block.orientation(1, false), Block.intern(Block.of("minecraft:oak_fence", { north: "true", east: "false" }))))).toBe(
      "minecraft:oak_fence[east=true,south=false]",
    );
    expect(Block.keyOf(Block.turnState(Block.orientation(1, false), Block.intern(Block.of("minecraft:rail", { shape: "north_east" }))))).toBe("minecraft:rail[shape=south_east]");
    expect(Block.keyOf(Block.turnState(Block.orientation(1, false), Block.intern(Block.of("minecraft:oak_sign", { rotation: "8" }))))).toBe("minecraft:oak_sign[rotation=12]");
    // Composing orientations is applying them one after the other.
    for (const outer of Array.range(0, 7)) {
      for (const inner of Array.range(0, 7)) {
        const [x1, z1] = Block.turn(inner, 3, 1);
        const [x2, z2] = Block.turn(outer, x1, z1);
        expect(Block.turn(Block.compose(outer, inner), 3, 1)).toEqual([x2, z2]);
      }
    }
  });
});
