import { Minestom, MinestomServer } from "@minekube/minestom";
import { Array, Cause, Effect, Schema, Stream, String } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import type * as Host from "../../../src/world/Host.ts";
import { now } from "../../../src/world/jdk.ts";
import * as WorldSurface from "../../../src/world/minestom.ts";

// Cases of the world surface that need a real Minestom, for world.e2e.ts: each runs on an instance of its own, drives
// the world host directly (elements made, props set, a commit) where it must time a change exactly, and reports
// `Checked` with what it saw. The test reads the reports from the game's recording.

const Block = Java.type("net.minestom.server.instance.block.Block");

type Instance = net.minestom.server.instance.Instance;

export const Message = UiSchema.TaggedEnum({
  Checked: { name: Schema.String, ok: Schema.Boolean, saw: Schema.String },
});
type Message = typeof Message.Type;

/** A fresh instance, gone when the case ends; `generator` its own, if any. */
const scratch = (generator?: (unit: net.minestom.server.instance.generator.GenerationUnit) => void) =>
  Effect.gen(function* () {
    const { process } = yield* MinestomServer;
    const instance: Instance = process.instance().createInstanceContainer();
    instance.setChunkSupplier(WorldSurface.lightingChunks);
    instance.enableAutoChunkLoad(false);
    if (generator !== undefined) instance.setGenerator(generator);
    yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
    return instance;
  });

/** A box element made on the host and placed under its root. */
const box = (world: WorldSurface.WorldSurface, from: readonly [number, number, number], to: readonly [number, number, number], block: string): Host.Node => {
  const node = world.renderer.createElement("box", { from: { x: from[0], y: from[1], z: from[2] }, to: { x: to[0], y: to[1], z: to[2] }, block });
  world.renderer.insertBefore(world.container, node, undefined);
  return node;
};

const commit = (world: WorldSurface.WorldSurface) => world.renderer.commit?.();

/** The block at a place, as Minestom has it: its state, and whether it carries a block entity's data or a handler. */
const seen = (instance: Instance, x: number, y: number, z: number) => {
  const block = instance.getBlock(x, y, z);
  return `${block.state()}${block.hasNbt() ? " nbt" : ""}${block.handler() === null ? "" : " handler"}`;
};

/** A few ticks, for chunk loads and the listeners queued behind them. */
const ticks = Effect.sleep("200 millis");

/** Runs a case: what it saw, or what it failed with. */
const check = <E>(name: string, run: Effect.Effect<{ readonly ok: boolean; readonly saw: string }, E, MinestomServer>) =>
  run.pipe(
    Effect.map(({ ok, saw }) => Message.Checked({ name, ok, saw })),
    Effect.catchCause((cause) => Effect.succeed(Message.Checked({ name, ok: false, saw: Cause.pretty(cause) }))),
  );

const cases: ReadonlyArray<Effect.Effect<Message, never, MinestomServer>> = [
  // Chests replaced by stone take their block entities with them, and stone replaced by barrels gets them. A row of
  // three, since a commit's first change goes through setBlock anyway.
  check("block entity", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const world = yield* WorldSurface.surface(instance);
    const node = box(world, [0, 64, 0], [2, 64, 0], "minecraft:chest");
    commit(world);
    yield* world.loaded;
    const row = () => Array.map([0, 1, 2], (x) => seen(instance, x, 64, 0));
    const chests = row();
    world.renderer.setProp(node, "block", "minecraft:stone");
    commit(world);
    const stones = row();
    world.renderer.setProp(node, "block", "minecraft:barrel");
    commit(world);
    const barrels = row();
    const all = (blocks: ReadonlyArray<string>, key: string) => Array.every(blocks, (block) => String.startsWith(key)(block));
    const ok = all(chests, "minecraft:chest") && Array.every(stones, (block) => block === "minecraft:stone") && all(barrels, "minecraft:barrel");
    return { ok, saw: Array.join([...chests, ...stones, ...barrels], " | ") };
  }))),

  // Blocks changed while their chunk was not loaded show once it is.
  check("chunk loaded after a live change", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const world = yield* WorldSurface.surface(instance, { load: false });
    const node = box(world, [160, 64, 160], [163, 64, 163], "minecraft:stone");
    commit(world);
    world.renderer.setProp(node, "block", "minecraft:gold_block");
    commit(world);
    yield* Minestom.future(instance.loadChunk(10, 10));
    yield* ticks;
    const saw = seen(instance, 161, 64, 161);
    return { ok: saw === "minecraft:gold_block", saw };
  }))),

  // A chunk generated, then changed by a commit before it finished loading, gets the change once it has.
  check("chunk generated during a live change", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const world = yield* WorldSurface.surface(instance, { load: false });
    const node = box(world, [320, 64, 320], [323, 64, 323], "minecraft:stone");
    commit(world);
    const surfaceGenerator = instance.generator();
    let changed = false;
    // Right after the surface's generator drew the chunk, the view changes, while Minestom is still loading it.
    instance.setGenerator((unit: net.minestom.server.instance.generator.GenerationUnit) => {
      surfaceGenerator?.generate(unit);
      if (changed) return;
      changed = true;
      world.renderer.setProp(node, "block", "minecraft:gold_block");
      commit(world);
    });
    yield* Minestom.future(instance.loadChunk(20, 20));
    yield* ticks;
    const saw = seen(instance, 321, 64, 321);
    return { ok: changed && saw === "minecraft:gold_block", saw };
  }))),

  // Minestom makes chunks while the bundle thread works without a break, as a large view's first render does on a
  // slow server: making one never waits for it.
  check("chunk made while the bundle thread is busy", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const loading = instance.loadChunk(30, 30);
    const until = now() + 1500;
    let spins = 0;
    while (now() < until && instance.getChunk(30, 30) === null) spins++;
    const made = instance.getChunk(30, 30) !== null;
    yield* Minestom.future(loading);
    return { ok: made, saw: `made while busy: ${made} (${spins} spins)` };
  }))),

  // A chunk made without the surface's generator, as when the runtime skipped its call, gets the view's blocks once it
  // is loaded.
  check("chunk made without the surface's generator", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const world = yield* WorldSurface.surface(instance, { load: false });
    box(world, [480, 64, 480], [483, 64, 483], "minecraft:gold_block");
    commit(world);
    instance.setGenerator(null);
    yield* Minestom.future(instance.loadChunk(30, 30));
    yield* ticks;
    const saw = seen(instance, 481, 64, 481);
    return { ok: saw === "minecraft:gold_block", saw };
  }))),

  // A shape reaching past the dimension's height is cut there, and the rest of the commit is written.
  check("beyond the height", Effect.scoped(Effect.gen(function* () {
    const instance = yield* scratch();
    const world = yield* WorldSurface.surface(instance);
    const tall = box(world, [0, 300, 0], [0, 400, 0], "minecraft:stone");
    const low = box(world, [2, 64, 0], [2, 64, 0], "minecraft:stone");
    commit(world);
    yield* world.loaded;
    world.renderer.setProp(tall, "block", "minecraft:gold_block");
    world.renderer.setProp(low, "block", "minecraft:gold_block");
    commit(world);
    const saw = `${seen(instance, 0, 310, 0)} | ${seen(instance, 2, 64, 0)}`;
    return { ok: saw === "minecraft:gold_block | minecraft:gold_block", saw };
  }))),

  // The surface draws over the instance's own generator, carves it with air, gives it back where a shape went, and
  // hands the instance its generator back when it ends.
  check("the instance's own generator", Effect.gen(function* () {
    const stone = Block.fromKey("minecraft:stone");
    const own = (unit: net.minestom.server.instance.generator.GenerationUnit) => {
      if (stone !== null) unit.modifier().fillHeight(-64, 64, stone);
    };
    return yield* Effect.scoped(Effect.gen(function* () {
      const instance = yield* scratch(own);
      const before = instance.generator();
      const saw = yield* Effect.scoped(Effect.gen(function* () {
        const world = yield* WorldSurface.surface(instance);
        box(world, [0, 63, 0], [0, 63, 0], "minecraft:air");
        box(world, [0, 64, 0], [0, 65, 0], "minecraft:glass");
        const gold = box(world, [4, 63, 0], [4, 63, 0], "minecraft:gold_block");
        commit(world);
        yield* world.loaded;
        const drawn = Array.map([[1, 63, 1], [0, 63, 0], [0, 64, 0], [4, 63, 0]] as const, ([x, y, z]) => seen(instance, x, y, z));
        world.renderer.remove(gold);
        commit(world);
        return [...drawn, seen(instance, 4, 63, 0)];
      }));
      const restored = instance.generator() === before;
      const ok = Array.join(saw, " | ") === "minecraft:stone | minecraft:air | minecraft:glass | minecraft:gold_block | minecraft:stone" && restored;
      return { ok, saw: `${Array.join(saw, " | ")} | restored ${restored}` };
    }));
  })),
];

const Checks = WorldSurface.component({ name: "WorldChecks", model: Schema.Struct({ done: Schema.Int }), message: Message }).make({
  init: () => ({ done: 0 }),
  update: { Checked: ($) => $.evolve({ done: $.model.done + 1 }) },
  subscriptions: () => [Subscription.make("checks", Stream.fromIterable(cases).pipe(Stream.mapEffect((run) => run)))],
  view: (h) => h.region(),
});

export default Minestom.make(Effect.gen(function* () {
  const instance = yield* scratch();
  return yield* WorldSurface.mount(instance, Checks, {});
}));
