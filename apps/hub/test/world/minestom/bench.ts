import { Minestom, MinestomServer } from "@minekube/minestom";
import { Array, Clock, Effect, Schema, Stream, String } from "effect";
import { Renderer, Subscription, UiSchema } from "effect/ui";
import * as Block from "../../../src/world/Block.ts";
import * as Host from "../../../src/world/Host.ts";
import { now } from "../../../src/world/jdk.ts";
import * as Raster from "../../../src/world/Raster.ts";
import { Hall, Message as HallMessage } from "../hall.ts";
import * as WorldSurface from "../../../src/world/minestom.ts";

// Measures the world renderer on a real Minestom server (`test/world.e2e.ts` installs it and reads its recording): a
// hall of about 100k blocks made by a generator alone and by the renderer's, and a live change of 10k blocks in loaded
// chunks by every way Minestom offers: Instance.setBlock, AbsoluteBlockBatch, Chunk.setBlock under the chunk's lock,
// and the renderer's palette writes, with the server's tick times while the renderer's runs. It logs each number on a
// line starting with `world-bench`, and sends it as `Measured`.

const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const AbsoluteBlockBatch = Java.type("net.minestom.server.instance.batch.AbsoluteBlockBatch");
const BlockClass = Java.type("net.minestom.server.instance.block.Block");
const Vec = Java.type("net.minestom.server.coordinate.Vec");
const EventListener = Java.type("net.minestom.server.event.EventListener");
const EventNode = Java.type("net.minestom.server.event.EventNode");
const ServerTickMonitorEvent = Java.type("net.minestom.server.event.server.ServerTickMonitorEvent");

export const Message = UiSchema.TaggedEnum({
  /** A measurement in milliseconds: the median of its rounds, and the first. */
  Measured: { name: Schema.String, median: Schema.Finite, first: Schema.Finite },
});
type Message = typeof Message.Type;

type Instance = net.minestom.server.instance.Instance;



/** The chunks the hall is in, and a ring around them. */
const chunks = Array.flatMap(Array.range(-4, 3), (x) => Array.map(Array.range(-5, 4), (z) => [x, z] as const));

const fresh = (instances: net.minestom.server.instance.InstanceManager) => {
  const instance = instances.createInstanceContainer();
  instance.setChunkSupplier((at: Instance, x: number, z: number) => new LightingChunk(at, x, z));
  instance.enableAutoChunkLoad(false);
  return instance;
};

const loadAll = (instance: Instance) => Effect.forEach(chunks, ([x, z]) => Minestom.future(instance.loadChunk(x, z)), { concurrency: "unbounded", discard: true });

/** The Clock of `base`, its monotonic time from the JDK's nanosecond clock. */
const nanoClock = (base: Clock.Clock): Clock.Clock => ({
  currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
  currentTimeMillis: base.currentTimeMillis,
  currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
  currentTimeNanos: base.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => BigInt(Math.round(now() * 1e6)),
  monotonicTimeNanos: Effect.sync(() => BigInt(Math.round(now() * 1e6))),
  sleep: (duration) => base.sleep(duration),
});

const median = (values: ReadonlyArray<number>) => Array.sort(values, (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0))[Math.floor(values.length / 2)] ?? 0;
const ms = (value: number) => `${value.toFixed(2)} ms`;

const measure = Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instances = process.instance();
  const log = (line: string) => Effect.log(`world-bench ${line}`);
  yield* Effect.sleep("2 seconds");
  // The server's tick times, from a listener queued on the bundle's thread: the ticks never wait for it.
  const ticks: Array<number> = [];
  const events = process.eventHandler();
  if (events instanceof EventNode) {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const listener = EventListener.of(ServerTickMonitorEvent.class, (event: net.minestom.server.event.server.ServerTickMonitorEvent) => {
          ticks.push(event.getTickMonitor().getTickTime());
        });
        events.addListener(listener);
        return listener;
      }),
      (listener) => Effect.sync(() => events.removeListener(listener)),
    );
  }

  // The hall as the renderer sees it: mounted on a host that keeps what each commit changes.
  let pending: ReadonlyArray<Host.SectionChange> = [];
  const world = Host.make((changes) => {
    pending = changes;
  }, { clock: now });
  const started = now();
  // Every flush's duration, timed by the JDK's clock: GraalJS's own counts whole milliseconds.
  const flushes: Array<number> = [];
  const clock = yield* Clock.Clock;
  const root = yield* Renderer.mount(Hall, {}, world.container).pipe(
    Effect.provide([Renderer.layer(world.host), Renderer.slowPhases({ flush: "0 millis", onSlow: (slow) => slow.phase === "flush" && flushes.push(slow.duration) })]),
    Effect.provideService(Clock.Clock, nanoClock(clock)),
  );
  yield* Effect.sleep("50 millis");
  const total = Array.reduce(Array.fromIterable(world.sections()), 0, (sum, key) => {
    const section = world.section(key);
    let count = 0;
    for (let cell = 0; cell < Raster.cells; cell++) if (section !== undefined && section[cell] !== Block.air) count++;
    return sum + count;
  });
  yield* log(`hall ${total} blocks in ${world.stats().composed} sections: rasterized and composed in ${ms(world.stats().millis)} (mount ${ms(now() - started)})`);

  // Generators: the column runs a generator alone writes (as World.ts does), and the renderer's palette writes.
  const runs = new Map<string, Array<readonly [number, number, net.minestom.server.instance.block.Block]>>();
  for (const key of world.sections()) {
    const [sx, sy, sz] = Raster.sectionOf(key);
    const section = world.section(key);
    if (section === undefined) continue;
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const id = `${sx * 16 + x},${sz * 16 + z}`;
        let column = runs.get(id);
        if (column === undefined) runs.set(id, (column = []));
        for (let y = 0; y < 16; y++) {
          const state = section[(y << 8) | (z << 4) | x];
          if (state === Block.air) continue;
          const block = BlockClass.fromState(Block.keyOf(state));
          if (block !== null) column.push([sy * 16 + y, sy * 16 + y + 1, block]);
        }
      }
    }
  }
  const alone = (unit: net.minestom.server.instance.generator.GenerationUnit) => {
    const start = unit.absoluteStart(), end = unit.absoluteEnd(), modifier = unit.modifier();
    for (let x = start.blockX(); x < end.blockX(); x++) {
      for (let z = start.blockZ(); z < end.blockZ(); z++) {
        for (const [from, to, block] of runs.get(`${x},${z}`) ?? []) {
          if (to - from === 1) modifier.setBlock(x, from, z, block);
          else modifier.fill(new Vec(x, from, z), new Vec(x + 1, to, z + 1), block);
        }
      }
    }
  };
  const generators: Array<readonly [string, number]> = [];
  for (const round of Array.range(1, 3)) {
    const plain = fresh(instances);
    plain.setGenerator(alone);
    let at = now();
    yield* loadAll(plain);
    generators.push([`alone ${round}`, now() - at]);
    instances.unregisterInstance(plain);
    // The renderer's: the same surface the game mounts, filling its instance's chunks from the composed world.
    const rendered = fresh(instances);
    at = now();
    yield* Effect.scoped(Effect.gen(function* () {
      const surface = yield* WorldSurface.surface(rendered, { load: false });
      yield* Renderer.mount(Hall, {}, surface.container).pipe(Effect.provide(Renderer.layer(surface.renderer)));
      yield* Effect.sleep("1 millis");
      const mounted = now();
      generators.push([`renderer ${round}, mount (raster, compose: ${ms(surface.world.stats().millis)})`, mounted - at]);
      yield* loadAll(rendered);
      generators.push([`renderer ${round}, generate`, now() - mounted]);
    }));
    instances.unregisterInstance(rendered);
  }
  for (const [name, time] of generators) yield* log(`generate ${name}: ${ms(time)} for ${chunks.length} chunks`);

  // A live change: the carpet swaps, 10k blocks, in chunks already loaded.
  const swap = Effect.gen(function* () {
    const at = now();
    root.send(HallMessage.Swap());
    yield* Effect.sleep("1 millis");
    while (pending.length === 0) yield* Effect.sleep("1 millis");
    const changes = pending;
    pending = [];
    return { changes, commit: world.stats().millis, flush: flushes.at(-1) ?? 0, wall: now() - at };
  });
  const nothing = Effect.gen(function* () {
    const before = flushes.length;
    root.send(HallMessage.Nothing());
    while (flushes.length === before) yield* Effect.sleep("1 millis");
    return flushes.at(-1) ?? 0;
  });

  const strategies: ReadonlyArray<readonly [string, (instance: Instance, changes: ReadonlyArray<Host.SectionChange>) => Effect.Effect<number>]> = [
    ["Instance.setBlock", (instance, changes) =>
      Effect.sync(() => {
        const at = now();
        for (const change of changes) {
          for (const cell of change.changed) {
            const block = BlockClass.fromState(Block.keyOf(change.blocks[cell]));
            if (block !== null) instance.setBlock(change.x * 16 + (cell & 15), change.y * 16 + (cell >> 8), change.z * 16 + ((cell >> 4) & 15), block);
          }
        }
        return now() - at;
      })],
    ["AbsoluteBlockBatch", (instance, changes) =>
      Effect.callback<number>((resume) => {
        const at = now();
        const batch = new AbsoluteBlockBatch();
        for (const change of changes) {
          for (const cell of change.changed) {
            const block = BlockClass.fromState(Block.keyOf(change.blocks[cell]));
            if (block !== null) batch.setBlock(change.x * 16 + (cell & 15), change.y * 16 + (cell >> 8), change.z * 16 + ((cell >> 4) & 15), block);
          }
        }
        batch.apply(instance, () => resume(Effect.succeed(now() - at)));
      })],
    ["Chunk.setBlock, frozen light", (instance, changes) =>
      Effect.sync(() => {
        const at = now();
        for (const change of changes) {
          const chunk = instance.getChunk(change.x, change.z);
          if (chunk === null) continue;
          chunk.lockWriteLock();
          try {
            if (chunk instanceof LightingChunk) chunk.setFreezeInvalidation(true);
            for (const cell of change.changed) {
              const block = BlockClass.fromState(Block.keyOf(change.blocks[cell]));
              if (block !== null) chunk.setBlock(cell & 15, change.y * 16 + (cell >> 8), (cell >> 4) & 15, block);
            }
            if (chunk instanceof LightingChunk) {
              chunk.setFreezeInvalidation(false);
              chunk.invalidateNeighborsSection(change.y);
              chunk.invalidateResendDelay();
            }
          } finally {
            chunk.unlockWriteLock();
          }
        }
        return now() - at;
      })],
  ];

  const results = new Map<string, Array<number>>();
  const record = (name: string, value: number) => {
    const list = results.get(name) ?? [];
    list.push(value);
    results.set(name, list);
  };
  for (const round of Array.range(1, 6)) {
    const { changes, commit, flush, wall } = yield* swap;
    const blocks = Array.reduce(changes, 0, (sum, change) => sum + change.changed.length);
    record("swap: host commit (raster and compose)", commit);
    record("swap: whole flush (view, diff, host)", flush);
    record("swap: send to commit, waiting for the flush", wall);
    const idle = yield* nothing;
    record("re-render, nothing changed: whole flush", idle);
    // Each way of writing, on an instance of its own holding the hall as it was before the swap.
    for (const [name, write] of strategies) {
      const instance = fresh(instances);
      yield* Effect.scoped(Effect.gen(function* () {
        const surface = yield* WorldSurface.surface(instance, { load: false });
        yield* Renderer.mount(Hall, {}, surface.container).pipe(Effect.provide(Renderer.layer(surface.renderer)));
        yield* Effect.sleep("1 millis");
        yield* loadAll(instance);
      }));
      const took = yield* write(instance, changes);
      record(name, took);
      instances.unregisterInstance(instance);
    }
    // The renderer's own: a surface whose world is the hall before the swap, then the swap.
    const instance = fresh(instances);
    const reports: Array<WorldSurface.PatchReport> = [];
    yield* Effect.scoped(Effect.gen(function* () {
      const surface = yield* WorldSurface.surface(instance, { load: false, onPatch: (report) => reports.push(report) });
      const live = yield* Renderer.mount(Hall, {}, surface.container).pipe(Effect.provide(Renderer.layer(surface.renderer)));
      yield* Effect.sleep("1 millis");
      yield* loadAll(instance);
      yield* Effect.sleep("500 millis");
      const before = ticks.length;
      const at = now();
      live.send(HallMessage.Swap());
      while (reports.length < 2) yield* Effect.sleep("1 millis");
      record("renderer: send to patched", now() - at);
      // The ticks while it ran and just after, its light and packets going out.
      yield* Effect.sleep("300 millis");
      record("renderer: longest server tick around the swap", Math.max(0, ...ticks.slice(before)));
      const report = reports[1];
      if (report !== undefined) {
        record("renderer: palette writes under the chunk locks", report.write);
        record("renderer: packets", report.send);
      }
    }));
    instances.unregisterInstance(instance);
    yield* log(`round ${round}: ${blocks} blocks in ${changes.length} sections`);
  }
  // By name without the round or the mount's own numbers: "generate renderer, generate", "generate alone".
  for (const [name, time] of generators) record(`generate ${String.replace(/ \(.*\)$/, "")(String.replace(/ \d+(?=,|$)/, "")(name))}`, time);
  for (const [name, values] of results) yield* log(`${name}: median ${ms(median(values))}, first ${ms(values[0] ?? 0)}, all ${Array.join(Array.map(values, (value) => value.toFixed(1)), " ")}`);
  yield* log("done");
  return Array.map(Array.fromIterable(results), ([name, values]) => Message.Measured({ name, median: median(values), first: values[0] ?? 0 }));
}).pipe(Effect.scoped);

const Bench = WorldSurface.component({ name: "WorldBench", model: Schema.Struct({ measured: Schema.Int }), message: Message }).make({
  init: () => ({ measured: 0 }),
  update: { Measured: ($) => $.evolve({ measured: $.model.measured + 1 }) },
  subscriptions: () => [Subscription.make("bench", Stream.fromEffect(Effect.orDie(measure)).pipe(Stream.flatMap(Stream.fromIterable)))],
  view: (h) => h.region(),
});

export default Minestom.make(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instance = fresh(process.instance());
  yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
  return yield* WorldSurface.mount(instance, Bench, {});
}));

