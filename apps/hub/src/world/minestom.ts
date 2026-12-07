import { fromJava, Minestom, MinestomServer } from "@minekube/minestom";
import { Mount } from "@minekube/runtime";
import { Array, Effect, Queue, type Scope } from "effect";
import { Component, type Renderer } from "effect/ui";
import * as Block from "./Block.ts";
import * as Host from "./Host.ts";
import { now } from "./jdk.ts";
import * as Raster from "./Raster.ts";
import * as World from "./World.ts";

// The world vocabulary on Minestom. A world surface owns one instance's blocks: chunks not loaded yet are made by the
// instance's generator from the composed sections, so the first world costs what a generator alone costs; loaded
// chunks are patched in place, section by section, the way FAWE writes Paper's chunks: straight into the palettes
// under the chunk's write lock, light and heightmaps invalidated once per chunk, and one multi-block packet per
// changed section to the chunk's viewers (PERF.md has the measurements). Clicks, hits and steps on its blocks come back
// as the view's messages.

const BlockClass = Java.type("net.minestom.server.instance.block.Block");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const MultiBlockChangePacket = Java.type("net.minestom.server.network.packet.server.play.MultiBlockChangePacket");
const PlayerHand = Java.type("net.minestom.server.entity.PlayerHand");
const SectionModifier = Java.type("net.minestom.server.instance.generator.GeneratorImpl$SectionModifierImpl");
const AreaModifier = Java.type("net.minestom.server.instance.generator.GeneratorImpl$AreaModifierImpl");

type Instance = net.minestom.server.instance.Instance;
type Chunk = net.minestom.server.instance.Chunk;
type JBlock = net.minestom.server.instance.block.Block;
type GenerationUnit = net.minestom.server.instance.generator.GenerationUnit;

export interface Options {
  /**
   * Loads the chunks the world has blocks in, and a ring of `margin` chunks around them (1 by default): a client draws
   * a chunk only once the eight around it are loaded. Off, the instance's own loading decides.
   */
  readonly load?: boolean | undefined;
  readonly margin?: number | undefined;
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

/** The Minestom blocks of interned states, looked up once each. */
const blocks = (air: JBlock) => {
  const byId: Array<JBlock | undefined> = [];
  const stateIds: Array<number> = [];
  const special: Array<boolean> = [];
  const unknown = new Set<string>();
  const lookup = (id: number): JBlock => {
    const known = byId[id];
    if (known !== undefined) return known;
    const key = Block.keyOf(id);
    const found = BlockClass.fromState(key) ?? BlockClass.fromKey(Block.stateOf(id).id);
    if (found === null && !unknown.has(key)) unknown.add(key);
    const block = found ?? air;
    byId[id] = block;
    stateIds[id] = block.stateId();
    // Blocks with a block entity go through the chunk's setBlock, which keeps the entity for the chunk packet.
    special[id] = block.blockEntityType() !== null || block.handler() !== null;
    return block;
  };
  return {
    block: lookup,
    stateId: (id: number): number => stateIds[id] ?? lookup(id).stateId(),
    special: (id: number): boolean => special[id] ?? (lookup(id), special[id] === true),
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

/**
 * Writes changed sections into a loaded chunk: straight into its palettes under its write lock, a block with a block
 * entity through the chunk's `setBlock`; then the chunk's light, heightmaps and packet caches, once.
 */
const writeChunk = (chunk: Chunk, sections: ReadonlyArray<Host.SectionChange>, table: Table) => {
  chunk.lockWriteLock();
  try {
    let poke: readonly [number, number, number, number] | undefined;
    let top = Number.NEGATIVE_INFINITY;
    for (const change of sections) {
      const palette = chunk.getSection(change.y).blockPalette();
      const { blocks: states, changed } = change;
      const baseY = change.y * 16;
      for (let at = 0; at < changed.length; at++) {
        const cell = changed[at];
        const id = states[cell];
        const x = cell & 15, y = cell >> 8, z = (cell >> 4) & 15;
        if (table.special(id)) chunk.setBlock(x, baseY + y, z, table.block(id));
        else palette.set(x, y, z, table.stateId(id));
      }
      const first = changed[0];
      poke ??= first === undefined ? undefined : [first & 15, baseY + (first >> 8), (first >> 4) & 15, states[first]];
      top = Math.max(top, baseY + 15);
    }
    // One setBlock with the block now there: the chunk forgets its sky occlusion, and the light of the sections
    // around it is computed again and sent after the platform's short delay. The other changed sections the same.
    if (poke !== undefined) chunk.setBlock(poke[0], poke[1], poke[2], table.block(poke[3]));
    if (chunk instanceof LightingChunk) for (const change of sections) chunk.invalidateNeighborsSection(change.y);
    chunk.motionBlockingHeightmap().refresh(top);
    chunk.worldSurfaceHeightmap().refresh(top);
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
 * Fills a generation unit from the composed world: section by section, straight into the palettes the generator gives
 * (a whole section of one block as a fill), blocks with a block entity through the modifier.
 */
const generate = (world: Host.WorldHost, table: Table) => (unit: GenerationUnit) => {
  const start = unit.absoluteStart();
  const modifier = unit.modifier();
  const units = modifier instanceof AreaModifier ? Array.fromIterable(modifier.sections()) : [unit];
  for (const section of units) {
    const sectionStart = section === unit ? start : section.absoluteStart();
    const sx = sectionStart.blockX() >> 4, sy = sectionStart.blockY() >> 4, sz = sectionStart.blockZ() >> 4;
    const composed = world.section(Raster.sectionKey(sx, sy, sz));
    if (composed === undefined) continue;
    const sectionModifier = section.modifier();
    const palette = sectionModifier instanceof SectionModifier ? sectionModifier.genSection().blocks() : undefined;
    for (let cell = 0; cell < Raster.cells; cell++) {
      const id = composed[cell];
      if (id === Block.air) continue;
      const x = cell & 15, y = cell >> 8, z = (cell >> 4) & 15;
      if (palette !== undefined && !table.special(id)) palette.set(x, y, z, table.stateId(id));
      else sectionModifier.setBlock(sectionStart.blockX() + x, sectionStart.blockY() + y, sectionStart.blockZ() + z, table.block(id));
    }
  }
};

const faces: Readonly<Record<string, World.Face>> = { BOTTOM: "down", TOP: "up", NORTH: "north", SOUTH: "south", WEST: "west", EAST: "east" };

/**
 * The world surface on `instance`: its generator makes chunks from the view's world, commits patch loaded chunks,
 * and events on its blocks go to the view. Everything is released with the Scope: the generator, the listeners, and
 * the chunks it loaded stay as they are.
 */
export const surface = (instance: Instance, options?: Options): Effect.Effect<WorldSurface, never, Scope.Scope | MinestomServer> =>
  Effect.gen(function* () {
    const air = BlockClass.fromKey("minecraft:air");
    if (air === null) return yield* Effect.die("Minestom has no minecraft:air");
    const table = blocks(air);
    const margin = options?.margin ?? 1;
    const load = options?.load ?? true;
    /** Chunks to load, which the loader below takes one commit at a time. */
    const wanted = yield* Queue.unbounded<ReadonlyArray<readonly [number, number]>>();
    const requested = new Set<string>();

    const apply = (changes: ReadonlyArray<Host.SectionChange>) => {
      const started = now();
      let written = 0, chunksTouched = 0, sent = 0;
      const toLoad: Array<readonly [number, number]> = [];
      const ready: Array<readonly [Chunk, ReadonlyArray<Host.SectionChange>]> = [];
      for (const { x, z, sections } of byChunk(changes).values()) {
        const chunk = instance.getChunk(x, z);
        if (chunk !== null && chunk.isLoaded()) {
          writeChunk(chunk, sections, table);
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

    const world = Host.make(apply, { clock: now });
    yield* Effect.acquireRelease(
      Effect.sync(() => instance.setGenerator(generate(world, table))),
      () => Effect.sync(() => instance.setGenerator(null)),
    );
    const loadAll = (chunks: ReadonlyArray<readonly [number, number]>) =>
      Effect.forEach(chunks, ([x, z]) => Effect.ignore(Minestom.future(instance.loadChunk(x, z))), { concurrency: "unbounded", discard: true });
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(wanted), loadAll)));

    const player = (value: net.minestom.server.entity.Player): World.PlayerId => fromJava("java.util.UUID", value.getUuid());
    const event = (who: net.minestom.server.entity.Player, x: number, y: number, z: number, face: World.Face, hand: "main" | "off"): World.BlockEvent => ({
      player: player(who),
      position: { x, y, z },
      face,
      hand,
    });
    const inWorld = (target: Instance) => target === instance;
    yield* Minestom.on("net.minestom.server.event.player.PlayerBlockInteractEvent", (e) =>
      Effect.sync(() => {
        if (!inWorld(e.getInstance())) return;
        const at = e.getBlockPosition();
        const handled = world.fire(at.blockX(), at.blockY(), at.blockZ(), "click", event(e.getPlayer(), at.blockX(), at.blockY(), at.blockZ(), faces[e.getBlockFace().name()] ?? "up", e.getHand() === PlayerHand.OFF ? "off" : "main"));
        if (handled) e.setBlockingItemUse(true);
      }));
    yield* Minestom.on("net.minestom.server.event.player.PlayerStartDiggingEvent", (e) =>
      Effect.sync(() => {
        if (!inWorld(e.getInstance())) return;
        const at = e.getBlockPosition();
        world.fire(at.blockX(), at.blockY(), at.blockZ(), "break", event(e.getPlayer(), at.blockX(), at.blockY(), at.blockZ(), faces[e.getBlockFace().name()] ?? "up", "main"));
      }));
    // The world is the view's: a player breaks none of its blocks.
    yield* Minestom.on("net.minestom.server.event.player.PlayerBlockBreakEvent", (e) =>
      Effect.sync(() => {
        const at = e.getBlockPosition();
        if (inWorld(e.getInstance()) && world.elementAt(at.blockX(), at.blockY(), at.blockZ()) !== undefined) e.setCancelled(true);
      }));
    /** The block each player's feet were last in, and the block they last stood on, to send only changes. */
    const feet = new Map<string, string>();
    const standing = new Map<string, string>();
    yield* Minestom.on("net.minestom.server.event.player.PlayerMoveEvent", (e) =>
      Effect.sync(() => {
        const who = e.getPlayer();
        const id = player(who);
        if (!inWorld(e.getInstance())) return;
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
        world.fire(x, below, z, "step", event(who, x, below, z, "up", "main"));
      }));
    yield* Minestom.on("net.minestom.server.event.player.PlayerDisconnectEvent", (e) =>
      Effect.sync(() => {
        const id = player(e.getPlayer());
        feet.delete(id);
        standing.delete(id);
        world.move(id, undefined);
      }));
    yield* Effect.addFinalizer(() =>
      table.unknown.size === 0 ? Effect.void : Effect.logWarning(`The world names blocks Minestom does not know, placed as air: ${Array.join(Array.fromIterable(table.unknown), ", ")}`));

    return {
      renderer: world.host,
      container: world.container,
      world,
      loaded: Effect.suspend(() => {
        const chunks: Array<readonly [number, number]> = [];
        for (const key of world.sections()) {
          const [x, , z] = Raster.sectionOf(key);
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

/** `Component.define(...).logic(...)` finished with a world view. */
export const component: Component.Define<World.Elements> = Component.withElements(World.vocabulary);

/**
 * Mounts `game`, a component of the world vocabulary, as the bundle's game: its view is `instance`'s blocks. Runs until
 * the revision stops; the blocks stay as they are, the generator and the listeners go.
 */
export const mount = <Props, Events, R>(
  instance: Instance,
  game: Component.Mountable<Props, Events, R>,
  props: Props,
  options?: Options,
): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer | Scope.Scope> =>
  Effect.gen(function* () {
    const server = yield* MinestomServer;
    const view = Effect.map(surface(instance, options), ({ renderer, container }) => ({ renderer, container })).pipe(Effect.provideService(MinestomServer, server));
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
