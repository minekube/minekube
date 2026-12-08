import { fromJava, Minestom, MinestomServer } from "@minekube/minestom";
import { Mount } from "@minekube/runtime";
import { Array, Effect, Queue, Result, Schedule, type Scope } from "effect";
import { Component, type Renderer, type View } from "effect/ui";
import * as Block from "./Block.ts";
import * as Host from "./Host.ts";
import { constructorAs, int, now } from "./jdk.ts";
import { nextTask } from "../kit/Reveal.ts";
import * as Scene from "../scene/minestom.ts";
import * as Place from "./Place.ts";
import * as Raster from "./Raster.ts";
import * as World from "./World.ts";

// The world vocabulary on Minestom. A world surface owns one instance's blocks: chunks not loaded yet are made by the
// instance's generator from the composed sections, so the first world costs what a generator alone costs; loaded
// chunks are patched in place, section by section, the way FAWE writes Paper's chunks: straight into the palettes
// under the chunk's write lock, light and heightmaps invalidated once per chunk, and one multi-block packet per
// changed section to the chunk's viewers (PERF.md has the measurements). Clicks, hits and steps on its blocks come back
// as the view's messages.

const BlockClass = Java.type("net.minestom.server.instance.block.Block");
const ChunkSupplier = Java.type("net.minestom.server.utils.chunk.ChunkSupplier");
const InstanceClass = Java.type("net.minestom.server.instance.Instance");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const MultiBlockChangePacket = Java.type("net.minestom.server.network.packet.server.play.MultiBlockChangePacket");
const PlayerHand = Java.type("net.minestom.server.entity.PlayerHand");
const SectionModifier = Java.type("net.minestom.server.instance.generator.GeneratorImpl$SectionModifierImpl");
const AreaModifier = Java.type("net.minestom.server.instance.generator.GeneratorImpl$AreaModifierImpl");
const EventListenerClass = Java.type("net.minestom.server.event.EventListener");
const ListenerResult = Java.type("net.minestom.server.event.EventListener$Result");
const InstanceChunkLoadEvent = Java.type("net.minestom.server.event.instance.InstanceChunkLoadEvent");
const RemoveEntityFromInstanceEvent = Java.type("net.minestom.server.event.instance.RemoveEntityFromInstanceEvent");
const PlayerBlockInteractEvent = Java.type("net.minestom.server.event.player.PlayerBlockInteractEvent");
const PlayerStartDiggingEvent = Java.type("net.minestom.server.event.player.PlayerStartDiggingEvent");
const PlayerBlockBreakEvent = Java.type("net.minestom.server.event.player.PlayerBlockBreakEvent");
const PlayerMoveEvent = Java.type("net.minestom.server.event.player.PlayerMoveEvent");
const PlayerClass = Java.type("net.minestom.server.entity.Player");

type Instance = net.minestom.server.instance.Instance;
type Chunk = net.minestom.server.instance.Chunk;
type JBlock = net.minestom.server.instance.block.Block;
type GenerationUnit = net.minestom.server.instance.generator.GenerationUnit;
type Generator = net.minestom.server.instance.generator.Generator;
type InstanceEvent = net.minestom.server.event.trait.InstanceEvent;
type EventListener<E> = net.minestom.server.event.EventListener<E>;
type JClass<E> = java.lang.Class<E>;

export interface Options {
  /**
   * Loads the chunks the world has blocks in, and a ring of `margin` chunks around them (1 by default): a client draws
   * a chunk only once the eight around it are loaded. Off, the instance's own loading decides.
   */
  readonly load?: boolean | undefined;
  readonly margin?: number | undefined;
  /**
   * The world under the view, by section (`Host.Options.base`), where the instance's own generator does not say it:
   * what a removed shape gives back. By default, what that generator made, and air where there is none.
   */
  readonly base?: ((key: number) => Uint16Array | undefined) | undefined;
  /**
   * Milliseconds a commit holds the bundle's thread at most, about: a larger one, as a world's first, is rasterized,
   * composed and written in slices, other tasks on the thread, a player joining, running between them. Until a
   * section's turn comes, it shows what it showed before. Off, a commit is done at once. Under the runtime's budget for
   * a call on the thread (50 ms on Minestom), a slice is not logged as slow; one only overruns it by its last step.
   */
  readonly slice?: number | undefined;
  /** What a commit cost on the server thread, for measurements. */
  readonly onPatch?: ((report: PatchReport) => void) | undefined;
}

/** What one commit cost to apply. */
export interface PatchReport {
  readonly sections: number;
  readonly blocks: number;
  readonly chunks: number;
  /** Milliseconds: writing the palettes under the chunks' write locks, and sending the packets. */
  readonly write: number;
  readonly send: number;
}

/** The world host on an instance, with the surface `Mount` renders on. */
export interface WorldSurface {
  readonly renderer: Renderer.Host<Host.Node>;
  readonly container: Host.Node;
  readonly world: Host.WorldHost;
  /** Loads every chunk the world needs that is not loaded yet, its generator filling them. */
  readonly loaded: Effect.Effect<void>;
}

/** The Minestom blocks of interned states, looked up once each, and what a write must know of the states it replaces. */
const blocks = (air: JBlock) => {
  const byId: Array<JBlock | undefined> = [];
  const stateIds: Array<number> = [];
  const special: Array<boolean> = [];
  const unknown = new Set<string>();
  /** Blocks a palette cannot hold alone: a block entity, a handler or NBT, which the chunk keeps beside the palette. */
  const isSpecial = (block: JBlock) => block.blockEntityType() !== null || block.handler() !== null || block.hasNbt();
  const lookup = (id: number): JBlock => {
    const known = byId[id];
    if (known !== undefined) return known;
    // Nothing placed, written, is air: what a removed shape leaves where no base says otherwise.
    const key = id === Block.none ? "minecraft:air" : Block.keyOf(id);
    const found = BlockClass.fromState(key) ?? BlockClass.fromKey(Block.stateOf(id).id);
    if (found === null && !unknown.has(key)) unknown.add(key);
    const block = found ?? air;
    byId[id] = block;
    stateIds[id] = block.stateId();
    special[id] = isSpecial(block);
    return block;
  };
  const specialStates = new Map<number, boolean>();
  const interned = new Map<number, number>();
  return {
    block: lookup,
    stateId: (id: number): number => stateIds[id] ?? lookup(id).stateId(),
    special: (id: number): boolean => special[id] ?? (lookup(id), special[id] === true),
    /** Whether the state Minestom numbers `stateId` may have a block entity, which only the chunk's setBlock removes. */
    specialState: (stateId: number): boolean => {
      const known = specialStates.get(stateId);
      if (known !== undefined) return known;
      const block = BlockClass.fromStateId(stateId);
      const answer = block !== null && isSpecial(block);
      specialStates.set(stateId, answer);
      return answer;
    },
    /** The interned state of the one Minestom numbers `stateId`, to read what another generator made. */
    intern: (stateId: number): number => {
      const known = interned.get(stateId);
      if (known !== undefined) return known;
      const block = BlockClass.fromStateId(stateId);
      const id = block === null ? Block.air : Block.internKey(block.state());
      interned.set(stateId, id);
      return id;
    },
    unknown,
  };
};

type Table = ReturnType<typeof blocks>;

/** Changed sections grouped by the chunk they are in. */
const byChunk = (changes: ReadonlyArray<Host.SectionChange>) => {
  const chunks = new Map<string, { readonly x: number; readonly z: number; readonly sections: Array<Host.SectionChange> }>();
  for (const change of changes) {
    const id = `${change.x},${change.z}`;
    let chunk = chunks.get(id);
    if (chunk === undefined) chunks.set(id, (chunk = { x: change.x, z: change.z, sections: [] }));
    chunk.sections.push(change);
  }
  return chunks;
};

/** The one state a change makes its whole section, if it does. */
const uniformState = (change: Host.SectionChange): number | undefined => {
  const { blocks: states, changed } = change;
  if (changed.length !== Raster.cells) return undefined;
  const first = states[0];
  for (let cell = 1; cell < Raster.cells; cell++) if (states[cell] !== first) return undefined;
  return first;
};

/**
 * Writes changed sections into a loaded chunk: straight into its palettes under its write lock; through the chunk's
 * `setBlock` where the new block or the one it replaces has a block entity, a handler or NBT, so the chunk adds or
 * drops it. A section made one block is one fill of its palette, or nothing where it is that block already. Then the
 * chunk's light, the heightmaps of the changed columns and its packet caches, once.
 */
const writeChunk = (chunk: Chunk, sections: ReadonlyArray<Host.SectionChange>, table: Table) => {
  chunk.lockWriteLock();
  try {
    let poke: readonly [number, number, number, number] | undefined;
    /** Per column (z * 16 + x), the highest block changed in it. */
    const tops = new Map<number, number>();
    for (const change of sections) {
      const palette = chunk.getSection(change.y).blockPalette();
      const { blocks: states, changed } = change;
      const baseY = change.y * 16;
      const whole = uniformState(change);
      if (whole !== undefined && !table.special(whole)) {
        // A section made one block: nothing to write where it is that block already, one fill where it is another
        // that has no block entity to drop.
        const single = palette.singleValue();
        const stateId = table.stateId(whole);
        if (single === stateId) continue;
        if (single !== -1 && !table.specialState(single)) {
          palette.fill(stateId);
          for (let column = 0; column < 256; column++) tops.set(column, Math.max(tops.get(column) ?? Number.NEGATIVE_INFINITY, baseY + 15));
          poke ??= [0, baseY, 0, whole];
          continue;
        }
      }
      for (let at = 0; at < changed.length; at++) {
        const cell = changed[at];
        const id = states[cell];
        const x = cell & 15, y = cell >> 8, z = (cell >> 4) & 15;
        if (table.special(id) || table.specialState(palette.get(x, y, z))) chunk.setBlock(x, baseY + y, z, table.block(id));
        else palette.set(x, y, z, table.stateId(id));
        const column = (z << 4) | x;
        tops.set(column, Math.max(tops.get(column) ?? Number.NEGATIVE_INFINITY, baseY + y));
      }
      const first = changed[0];
      poke ??= first === undefined ? undefined : [first & 15, baseY + (first >> 8), (first >> 4) & 15, states[first]];
    }
    // One setBlock with the block now there: the chunk forgets its sky occlusion, and the light of the sections
    // around it is computed again and sent after the platform's short delay. The other changed sections the same.
    if (poke !== undefined) chunk.setBlock(poke[0], poke[1], poke[2], table.block(poke[3]));
    if (chunk instanceof LightingChunk) for (const change of sections) chunk.invalidateNeighborsSection(change.y);
    // A heightmap is refreshed down from where a column may now be highest: its old height or its highest change.
    for (const heightmap of [chunk.motionBlockingHeightmap(), chunk.worldSurfaceHeightmap()]) {
      for (const [column, top] of tops) {
        const x = column & 15, z = column >> 4;
        heightmap.refresh(x, z, Math.max(top, heightmap.getHeight(x, z)));
      }
    }
    chunk.invalidate();
  } finally {
    chunk.unlockWriteLock();
  }
};

/** One multi-block packet per changed section, to the chunk's viewers. */
const sendChunk = (chunk: Chunk, sections: ReadonlyArray<Host.SectionChange>, table: Table) => {
  if (chunk.getViewers().isEmpty()) return;
  for (const change of sections) {
    const { blocks: states, changed } = change;
    const entries: Array<number> = [];
    for (let at = 0; at < changed.length; at++) {
      const cell = changed[at];
      // The packet numbers a section's blocks x, z, y: (x << 8) | (z << 4) | y, the state above them.
      entries.push(table.stateId(states[cell]) * 4096 + (((cell & 15) << 8) | (((cell >> 4) & 15) << 4) | (cell >> 8)));
    }
    chunk.sendPacketToViewers(new MultiBlockChangePacket(change.x, change.y, change.z, Java.to(entries, "long[]")));
  }
};

/**
 * Chunks lit as the client lights them, `LightingChunk`, for `Instance.setChunkSupplier`: made by its Java constructor
 * on the thread that loads the chunk. A JS function there would hold every chunk's creation until the bundle thread is
 * free, and fail it after a second (the runtime's `Host.call`), leaving the chunk unloaded: while a large view renders,
 * or a slow server compiles the bundle.
 */
export const lightingChunks: net.minestom.server.utils.chunk.ChunkSupplier = constructorAs(ChunkSupplier.class, LightingChunk.class, InstanceClass.class, int, int);

/**
 * Loads `chunks` of `instance`, all at once, each asked for again while it fails, five times over three seconds; the
 * chunks that never loaded.
 */
export const loadChunks = (instance: Instance, chunks: ReadonlyArray<readonly [number, number]>): Effect.Effect<ReadonlyArray<readonly [number, number]>> =>
  Effect.forEach(chunks, ([x, z]) =>
    Effect.suspend(() => Minestom.future(instance.loadChunk(x, z))).pipe(
      Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 5 }),
      Effect.as(Array.empty<readonly [number, number]>()),
      Effect.orElseSucceed(() => [[x, z] as const]),
    ), { concurrency: "unbounded" }).pipe(Effect.map(Array.flatten));

const faces: Readonly<Record<string, World.Face>> = { BOTTOM: "down", TOP: "up", NORTH: "north", SOUTH: "south", WEST: "west", EAST: "east" };

/**
 * The world surface on `instance`: its generator makes chunks from the view's world, drawn over what the instance's
 * own generator makes; commits patch loaded chunks; events on its blocks go to the view. Everything is released with
 * the Scope: the instance gets its own generator back, the listeners go, and the chunks it loaded stay as they are.
 */
export const surface = (instance: Instance, options?: Options): Effect.Effect<WorldSurface, never, Scope.Scope> =>
  Effect.gen(function* () {
    const air = BlockClass.fromKey("minecraft:air");
    if (air === null) return yield* Effect.die("Minestom has no minecraft:air");
    const table = blocks(air);
    const margin = options?.margin ?? 1;
    const load = options?.load ?? true;
    /** The sections the instance's dimension has, `minSection` up to, not including, `maxSection`. */
    const dimension = instance.getCachedDimensionType();
    const minSection = dimension.minY() >> 4;
    const maxSection = minSection + (dimension.height() >> 4);
    const inDimension = (change: Host.SectionChange) => change.y >= minSection && change.y < maxSection;
    /** Chunks to load, which the loader below takes one commit at a time. */
    const wanted = yield* Queue.unbounded<ReadonlyArray<readonly [number, number]>>();
    const requested = new Set<string>();
    /** Chunks a commit could not write, said once the commit is done. */
    const failures = yield* Queue.unbounded<string>();
    /** What the instance's own generator made under the view's sections, read as it made them. */
    const bases = new Map<number, Uint16Array>();
    /** The composed section each section was generated from, by identity, until its chunk has loaded. */
    const generated = new Map<number, Uint16Array | undefined>();

    /** Writes sections into a loaded chunk and sends them: false, and the reason queued, when the chunk refused. */
    const patch = (chunk: Chunk, sections: ReadonlyArray<Host.SectionChange>) => {
      const written = Result.try(() => writeChunk(chunk, sections, table));
      if (Result.isFailure(written)) {
        Queue.offerUnsafe(failures, `Writing chunk ${chunk.getChunkX()}, ${chunk.getChunkZ()} failed: ${String(written.failure)}`);
        return false;
      }
      return true;
    };

    const apply = (all: ReadonlyArray<Host.SectionChange>) => {
      const started = now();
      let written = 0, chunksTouched = 0, sent = 0;
      const toLoad: Array<readonly [number, number]> = [];
      const ready: Array<readonly [Chunk, ReadonlyArray<Host.SectionChange>]> = [];
      // Chunk by chunk, so a chunk that refuses keeps no other from its blocks.
      for (const { x, z, sections } of byChunk(Array.filter(all, inDimension)).values()) {
        const chunk = instance.getChunk(x, z);
        if (chunk !== null && chunk.isLoaded() && patch(chunk, sections)) {
          ready.push([chunk, sections]);
          chunksTouched++;
          for (const section of sections) written += section.changed.length;
        }
        if (!load) continue;
        for (let dx = -margin; dx <= margin; dx++) {
          for (let dz = -margin; dz <= margin; dz++) {
            const id = `${x + dx},${z + dz}`;
            if (requested.has(id)) continue;
            requested.add(id);
            toLoad.push([x + dx, z + dz]);
          }
        }
      }
      const writeDone = now();
      for (const [chunk, sections] of ready) {
        sendChunk(chunk, sections, table);
        sent += sections.length;
      }
      if (toLoad.length > 0) Queue.offerUnsafe(wanted, toLoad);
      options?.onPatch?.({ sections: sent, blocks: written, chunks: chunksTouched, write: writeDone - started, send: now() - writeDone });
    };

    const slice = options?.slice;
    /** Wakes the worker below when a commit left work, once however many did. */
    const work = yield* Queue.dropping<void>(1);
    const world = Host.make(apply, {
      clock: now,
      base: (key) => bases.get(key) ?? options?.base?.(key),
      onWork: slice === undefined ? undefined : () => void Queue.offerUnsafe(work, undefined),
    });
    if (slice !== undefined) {
      // Each slice its own task on the thread, after what is queued there already.
      const slices: Effect.Effect<void> = Effect.suspend(() => world.work(slice) ? Effect.andThen(nextTask, slices) : Effect.void);
      yield* Effect.forkScoped(Effect.forever(Queue.take(work).pipe(Effect.andThen(nextTask), Effect.andThen(slices))));
    }

    /**
     * Fills a generation unit: the instance's own generator first, then the composed world over it, section by
     * section, straight into the palettes the generator gives, blocks a palette cannot hold alone through the
     * modifier. Where the view places nothing, what the other generator made stays, and is the base a removed shape
     * gives back.
     */
    const generate = (previous: Generator | null) => (unit: GenerationUnit) => {
      previous?.generate(unit);
      const start = unit.absoluteStart();
      const modifier = unit.modifier();
      const units = modifier instanceof AreaModifier ? Array.fromIterable(modifier.sections()) : [unit];
      for (const section of units) {
        const sectionStart = section === unit ? start : section.absoluteStart();
        const sx = sectionStart.blockX() >> 4, sy = sectionStart.blockY() >> 4, sz = sectionStart.blockZ() >> 4;
        const key = Raster.sectionKey(sx, sy, sz);
        const sectionModifier = section.modifier();
        const palette = sectionModifier instanceof SectionModifier ? sectionModifier.genSection().blocks() : undefined;
        if (previous !== null && palette !== undefined && world.section(key) !== undefined) {
          const base = new Uint16Array(Raster.cells);
          for (let cell = 0; cell < Raster.cells; cell++) base[cell] = table.intern(palette.get(cell & 15, cell >> 8, (cell >> 4) & 15));
          bases.set(key, base);
          world.rebase(key);
        }
        const composed = world.section(key);
        generated.set(key, composed);
        if (composed === undefined) continue;
        for (let cell = 0; cell < Raster.cells; cell++) {
          const id = composed[cell];
          if (id === Block.none) continue;
          const x = cell & 15, y = cell >> 8, z = (cell >> 4) & 15;
          if (palette !== undefined && !table.special(id)) palette.set(x, y, z, table.stateId(id));
          else sectionModifier.setBlock(sectionStart.blockX() + x, sectionStart.blockY() + y, sectionStart.blockZ() + z, table.block(id));
        }
      }
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = instance.generator();
        instance.setGenerator(generate(previous));
        return previous;
      }),
      (previous) => Effect.sync(() => instance.setGenerator(previous)),
    );
    // A chunk that never loads is reported, and asked for again by the next commit that changes blocks near it.
    const loadAll = (chunks: ReadonlyArray<readonly [number, number]>) =>
      Effect.flatMap(loadChunks(instance, chunks), (failed) => {
        for (const [x, z] of failed) requested.delete(`${x},${z}`);
        return failed.length === 0 ? Effect.void : Effect.logWarning(`Loading chunks ${Array.join(Array.map(failed, ([x, z]) => `${x}, ${z}`), "; ")} failed`);
      });
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(wanted), loadAll)));
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(failures), Effect.logWarning)));

    // Listeners on the instance's own events, never the server's: a world in one instance holds up no other. Those
    // that answer the event (cancel a break, block an item's use) hold it up while they run on the bundle's thread;
    // the others are queued there and the event goes on.
    const node = instance.eventNode();
    const listen = <E extends InstanceEvent>(type: JClass<E>, run: (event: E) => void, waits: boolean) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener: EventListener<E> = waits
            ? { eventType: () => type, run: (event) => (run(event), ListenerResult.SUCCESS) }
            : EventListenerClass.of(type, run);
          node.addListener(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => node.removeListener(listener)),
      );

    // A chunk gets what the view has in it once it is loaded, as loaded chunks do: what a commit changed since its
    // sections were generated, or all of it where the generator did not run, as when the runtime skipped the call.
    yield* listen(InstanceChunkLoadEvent.class, (e) => {
      const chunk = e.getChunk();
      const stale: Array<Host.SectionChange> = [];
      for (let sy = Math.max(chunk.getMinSection(), -32); sy < Math.min(chunk.getMaxSection(), 32); sy++) {
        const key = Raster.sectionKey(chunk.getChunkX(), sy, chunk.getChunkZ());
        const drawn = generated.get(key);
        generated.delete(key);
        const change = Host.difference(key, drawn, world.section(key));
        if (change !== undefined) stale.push(change);
      }
      if (stale.length > 0 && patch(chunk, stale)) sendChunk(chunk, stale, table);
    }, false);

    const player = (value: net.minestom.server.entity.Player): World.PlayerId => fromJava("java.util.UUID", value.getUuid());
    const event = (who: net.minestom.server.entity.Player, x: number, y: number, z: number, face: World.Face, hand: "main" | "off"): World.BlockEvent => ({
      player: player(who),
      position: { x, y, z },
      face,
      hand,
    });
    yield* listen(PlayerBlockInteractEvent.class, (e) => {
      const at = e.getBlockPosition();
      const handled = world.fire(at.blockX(), at.blockY(), at.blockZ(), "click", event(e.getPlayer(), at.blockX(), at.blockY(), at.blockZ(), faces[e.getBlockFace().name()] ?? "up", e.getHand() === PlayerHand.OFF ? "off" : "main"));
      if (handled) e.setBlockingItemUse(true);
    }, true);
    yield* listen(PlayerStartDiggingEvent.class, (e) => {
      const at = e.getBlockPosition();
      world.fire(at.blockX(), at.blockY(), at.blockZ(), "break", event(e.getPlayer(), at.blockX(), at.blockY(), at.blockZ(), faces[e.getBlockFace().name()] ?? "up", "main"));
    }, false);
    // The world is the view's: a player breaks none of its blocks.
    yield* listen(PlayerBlockBreakEvent.class, (e) => {
      const at = e.getBlockPosition();
      if (world.elementAt(at.blockX(), at.blockY(), at.blockZ()) !== undefined) e.setCancelled(true);
    }, true);
    /** The block each player's feet were last in, and the block they last stood on, to send only changes. */
    const feet = new Map<string, string>();
    const standing = new Map<string, string>();
    yield* listen(PlayerMoveEvent.class, (e) => {
      const id = player(e.getPlayer());
      const to = e.getNewPosition();
      const x = Math.floor(to.x()), y = Math.floor(to.y()), z = Math.floor(to.z());
      const here = `${x},${y},${z}`;
      if (feet.get(id) !== here) {
        feet.set(id, here);
        world.move(id, { x, y, z });
      }
      if (!e.isOnGround()) return;
      const below = Math.floor(to.y() - 0.001);
      const on = `${x},${below},${z}`;
      if (standing.get(id) === on) return;
      standing.set(id, on);
      world.fire(x, below, z, "step", event(e.getPlayer(), x, below, z, "up", "main"));
    }, false);
    // A player who leaves the instance, for another or the server, leaves every zone they were in.
    yield* listen(RemoveEntityFromInstanceEvent.class, (e) => {
      const entity = e.getEntity();
      if (!(entity instanceof PlayerClass)) return;
      const id = player(entity);
      feet.delete(id);
      standing.delete(id);
      world.move(id, undefined);
    }, false);
    yield* Effect.addFinalizer(() =>
      table.unknown.size === 0 ? Effect.void : Effect.logWarning(`The world names blocks Minestom does not know, placed as air: ${Array.join(Array.fromIterable(table.unknown), ", ")}`));

    return {
      renderer: world.host,
      container: world.container,
      world,
      loaded: Effect.suspend(() => {
        const chunks: Array<readonly [number, number]> = [];
        for (const key of world.sections()) {
          const [x, sy, z] = Raster.sectionOf(key);
          if (sy < minSection || sy >= maxSection) continue;
          for (let dx = -margin; dx <= margin; dx++) {
            for (let dz = -margin; dz <= margin; dz++) {
              const id = `${x + dx},${z + dz}`;
              if (instance.getChunk(x + dx, z + dz) !== null) continue;
              requested.add(id);
              chunks.push([x + dx, z + dz]);
            }
          }
        }
        return loadAll(Array.dedupeWith(chunks, (a, b) => a[0] === b[0] && a[1] === b[1]));
      }),
    } satisfies WorldSurface;
  });

/** The place vocabulary on Minestom: blocks, and displays whose worlds are instances; mounting it needs the server. */
export interface Elements extends Place.Elements<Scene.Platform, MinestomServer> {}

export const vocabulary: View.Vocabulary<Elements> = Place.vocabulary<Scene.Platform>();

/** `Component.define(...).logic(...)` finished with a place's view: blocks, and displays where blocks will not do. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`
export const component: Component.Define<Elements> = Component.withElements(vocabulary);

/**
 * Mounts `game`, a component of the place vocabulary, as the bundle's game: its blocks are `instance`'s, its displays
 * in `instance` unless they name another world. Runs until the revision stops; the blocks stay as they are, the
 * displays go, and so do the generator and the listeners.
 */
export const mount = <Props, Events, R>(
  instance: Instance,
  game: Component.Mountable<Props, Events, R>,
  props: Props,
  options?: Options,
): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer | Scope.Scope> =>
  Effect.gen(function* () {
    const server = yield* MinestomServer;
    const view = Effect.gen(function* () {
      const blocks = yield* surface(instance, options);
      const scene = yield* Scene.surface;
      const place = Place.host(blocks, scene, instance);
      // The first render in a task of its own: setting up is long enough on a cold server.
      yield* nextTask;
      return { renderer: place.host, container: place.container };
    }).pipe(Effect.provideService(MinestomServer, server));
    return yield* Mount.mount({
      define: component,
      view,
      component: game,
      props,
      host: server.host,
      recordings: server.host.getDataDirectory().resolve("recordings"),
      wireHost: "server",
    });
  });
