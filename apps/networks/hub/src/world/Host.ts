import { Array, Order, Predicate, Record, Schema } from "effect";
import type { Renderer, View } from "effect/ui";
import * as Block from "./Block.ts";
import * as Raster from "./Raster.ts";
import * as Shapes from "./Shapes.ts";
import * as World from "./World.ts";

// The Effect UI host for the world vocabulary. It keeps the rendered tree (nodes shaped like @minekube/runtime's
// `Tree`, and like a Scene's `Locator.Node`) and, at the end of each flush, works out which 16³ sections of the world
// changed and how:
//
// 1. A shape whose props changed (by value) or whose regions moved is rasterized again, alone (`Shapes.rasterize`).
// 2. Every section such a shape covers, before or after, is composed again: the rasters of the shapes in it, in
//    document order, later ones painting over earlier ones where their `replace` masks let them, on the base layer.
// 3. The composed section is compared with the one last committed; only changed sections, and in them the changed
//    cells, go to the platform, in one call per flush.
//
// A platform whose thread must not be held long (`Options.onWork`) has the commit leave that work to `work`, which it
// calls in slices: a shape a row at a time, then the sections chunk by chunk, each sent once composed.
//
// A flush that changed nothing does nothing, and `h.lazy` keeps unchanged subtrees from reaching the host at all. The
// host also knows, for every block it placed, the innermost element that placed it: `fire` sends a click, a break
// or a step there to the element, or the nearest one around it, that handles it.

/** A node of the rendered tree. */
export interface Node {
  readonly id: number;
  readonly tag?: string;
  text?: string;
  readonly attrs: Record<string, string>;
  readonly props: Record<string, unknown>;
  readonly children: Node[];
  parent?: Node | undefined;
  events?: { readonly handlers: Readonly<Record<string, View.Handler<unknown, any>>>; readonly dispatch: Renderer.Dispatch } | undefined;
  /** For a shape: what it placed when last rasterized. */
  raster?: Raster.Raster | undefined;
  /** Its place in document order, for shapes: later paints over earlier. */
  order: number;
}

/** A section that changed, for the platform to patch. */
export interface SectionChange {
  readonly key: number;
  /** Section coordinates: block coordinates divided by 16. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /**
   * The whole section as now composed: interned states (`Block.keyOf`); `Block.none` where neither a shape nor the
   * base places anything, so the platform keeps what it has there.
   */
  readonly blocks: Uint16Array;
  /** The cells that changed since the last commit. */
  readonly changed: Uint16Array;
}

export interface Options {
  /**
   * The world under the tree, by section: what shows where no shape places a block, and what a removed shape gives
   * back. Where it gives nothing (`Block.none`, or no section), a removed shape leaves air.
   */
  readonly base?: ((key: number) => Uint16Array | undefined) | undefined;
  /** Milliseconds, for `stats` and `work`: `performance.now` by default. */
  readonly clock?: (() => number) | undefined;
  /**
   * Called when a commit leaves its work, rasterizing, composing and applying, to `work`, which the platform then
   * calls in slices until it returns false: a large commit, as a world's first, never holds the platform's thread
   * long. Without it, a commit does all of its work at once.
   */
  readonly onWork?: (() => void) | undefined;
}

export interface WorldHost {
  readonly host: Renderer.Host<Node>;
  /** What to mount the view in. */
  readonly container: Node;
  /** The state at a block (`Block.keyOf` names it): air where the tree placed nothing. */
  readonly blockAt: (x: number, y: number, z: number) => number;
  /**
   * The composed section `key`, `Block.none` where nothing is placed, or undefined where the tree places nothing.
   * A commit that changes it makes a new array, so a platform can tell by identity which one it last wrote.
   */
  readonly section: (key: number) => Uint16Array | undefined;
  /**
   * Composes section `key` again on a base that changed (`Options.base`), without sending it: the platform already
   * holds that base, as when its generator just made it.
   */
  readonly rebase: (key: number) => void;
  /** Every section the tree places blocks in. */
  readonly sections: () => Iterable<number>;
  /** The element that placed the block, its innermost: undefined where none did. */
  readonly elementAt: (x: number, y: number, z: number) => Node | undefined;
  /**
   * Sends `event` with `payload` for the block at `x`, `y`, `z` to the innermost element there that handles it, or
   * the nearest one around it. False when none does or its handler sends no message.
   */
  readonly fire: (x: number, y: number, z: number, event: keyof World.Events, payload: World.BlockEvent) => boolean;
  /**
   * Where a player's feet are now, in block coordinates: sends `leave` to the zones they went out of and `enter` to
   * those they came into. `undefined` when they left the world: every zone they were in hears `leave`.
   */
  readonly move: (player: World.PlayerId, at: World.Vec3 | undefined) => void;
  /** What the last commits cost, for measurements. */
  readonly stats: () => Stats;
  /**
   * Does what commits left (`Options.onWork`) for about `millis`, at least a row of a shape or a section, and applies
   * what it composed; true while more is left. Until then the sections not composed yet show what they showed before.
   */
  readonly work: (millis: number) => boolean;
}

export interface Stats {
  /** Shapes rasterized and sections composed by the last commit, or slice of one (`work`), that did any work. */
  readonly rasterized: number;
  readonly composed: number;
  /** Sections and blocks it sent to the platform. */
  readonly sections: number;
  readonly blocks: number;
  /** Milliseconds it took, rasterizing and composing included. */
  readonly millis: number;
}

const shapeTags: ReadonlySet<string | undefined> = new Set(World.shapes);
const isShape = (node: Node): boolean => shapeTags.has(node.tag);
const isRegionProps = Schema.is(World.RegionProps);
const isZoneProps = Schema.is(World.ZoneProps);
const isMask = Schema.is(World.Mask);

/** A mask as a test of the state below a cell, its answers remembered per state. */
const maskTest = (mask: World.Mask): ((below: number) => boolean) => {
  if (mask._tag === "Air") return (below) => below === Block.none || below === Block.air;
  if (mask._tag === "Solid") return (below) => below !== Block.none && below !== Block.air;
  const exact = new Set<number>();
  const anyState = new Set<string>();
  for (const block of mask.blocks) {
    if (block.properties === undefined || Record.isEmptyRecord(block.properties)) anyState.add(block.id);
    else exact.add(Block.intern(block));
  }
  const known = new Map<number, boolean>();
  return (below) => {
    const cached = known.get(below);
    if (cached !== undefined) return cached;
    const answer = exact.has(below) || anyState.has(Block.stateOf(below).id);
    known.set(below, answer);
    return answer;
  };
};

/** Makes a world host; `apply` gets each commit's changed sections, in one call per flush, or per section in `work`. */
export const make = (apply: (changes: ReadonlyArray<SectionChange>) => void, options?: Options): WorldHost => {
  let next = 1;
  const node = (fields: Pick<Node, "tag" | "text" | "props">): Node => ({ id: next++, ...fields, attrs: {}, children: [], order: 0 });
  const container = node({ tag: "root", props: {} });
  /** Shapes to rasterize again. */
  const dirty = new Set<Node>();
  /** Shapes whose sections must be composed again though their rasters stay: a mask around them changed. */
  const recompose = new Set<Node>();
  let reordered = false;
  /** Per section, the shapes with blocks in it. */
  const index = new Map<number, Set<Node>>();
  /** Per section, what the last commit composed, and which shape placed each cell (its node id). */
  const committed = new Map<number, Uint16Array>();
  const owners = new Map<number, Int32Array>();
  const byId = new Map<number, Node>();
  const clock = options?.clock ?? (() => performance.now());
  /** Every zone made, and per player the zones they are in. */
  const zones = new Set<Node>();
  const inside = new Map<string, Set<Node>>();
  let lastStats: Stats = { rasterized: 0, composed: 0, sections: 0, blocks: 0, millis: 0 };

  /** Forgets the zones in a removed subtree: no player is in them any more, and none hears from them again. */
  const forgetZones = (at: Node) => {
    if (at.tag === "zone") {
      zones.delete(at);
      for (const [player, within] of inside) {
        within.delete(at);
        if (within.size === 0) inside.delete(player);
      }
    }
    for (const child of at.children) forgetZones(child);
  };

  const eachShape = (at: Node, f: (shape: Node) => void) => {
    if (isShape(at)) f(at);
    for (const child of at.children) eachShape(child, f);
  };

  const host: Renderer.Host<Node> = {
    createElement: (tag, props) => {
      const made = node({ tag, props: { ...props } });
      if (tag === "zone") zones.add(made);
      return made;
    },
    createText: (text) => node({ text, props: {} }),
    setText: (at, text) => {
      at.text = text;
    },
    setAttr: (at, name, value) => {
      if (value === undefined) delete at.attrs[name];
      else at.attrs[name] = value;
    },
    setProp: (at, name, value) => {
      if (same(at.props[name], value)) return;
      if (value === undefined) delete at.props[name];
      else at.props[name] = value;
      if (isShape(at)) dirty.add(at);
      else if (at.tag === "region") eachShape(at, (shape) => dirty.add(shape));
      else if (at.tag === "replace") eachShape(at, (shape) => recompose.add(shape));
    },
    insertBefore: (parent, at, ref) => {
      if (at.parent !== undefined) host.remove(at);
      at.parent = parent;
      const position = ref === undefined ? -1 : parent.children.indexOf(ref);
      if (position < 0) parent.children.push(at);
      else parent.children.splice(position, 0, at);
      reordered = true;
      eachShape(at, (shape) => dirty.add(shape));
    },
    remove: (at) => {
      const parent = at.parent;
      if (parent === undefined) return;
      parent.children.splice(parent.children.indexOf(at), 1);
      at.parent = undefined;
      reordered = true;
      eachShape(at, (shape) => dirty.add(shape));
      forgetZones(at);
    },
    parentOf: (at) => at.parent,
    nextOf: (at) => at.parent?.children[at.parent.children.indexOf(at) + 1],
    setEvents: (at, handlers, dispatch) => {
      at.events = { handlers, dispatch };
    },
    elements: [World.name],
    controlled: new Set(),
    runsMounts: false,
    commit: () => {
      if (dirty.size === 0 && recompose.size === 0) return;
      if (reordered) {
        let order = 0;
        const visit = (at: Node) => {
          at.order = order++;
          for (const child of at.children) visit(child);
        };
        visit(container);
        reordered = false;
      }
      for (const shape of dirty) queued.add(shape);
      // A shape changed again while it was being rasterized starts over.
      if (rasterizing !== undefined && dirty.has(rasterizing.shape)) rasterizing = undefined;
      for (const shape of recompose) requeued.add(shape);
      dirty.clear();
      recompose.clear();
      if (options?.onWork === undefined) work(Number.POSITIVE_INFINITY);
      else options.onWork();
    },
  };

  /** Shapes to rasterize, shapes whose sections to compose again, and sections to compose, left by commits. */
  const queued = new Set<Node>();
  const requeued = new Set<Node>();
  const pending = new Set<number>();
  /** The shape being rasterized, and how far. */
  let rasterizing: { readonly shape: Node; readonly steps: Generator<void, Raster.Raster> } | undefined;

  /**
   * Works through what commits left for about `millis`: every queued shape is rasterized before any section is
   * composed, so a section is composed from all of a commit's shapes. At once (`millis` infinite), what was composed
   * goes to the platform in one call; in slices, each section once composed.
   */
  const work = (millis: number): boolean => {
    const started = clock();
    const over = () => clock() - started >= millis;
    let rasterized = 0;
    /** Puts `raster` in place of what `shape` placed, its sections and those it left to be composed. */
    const place = (shape: Node, raster: Raster.Raster | undefined) => {
      for (const key of shape.raster?.keys() ?? []) {
        pending.add(key);
        index.get(key)?.delete(shape);
      }
      shape.raster = raster;
      if (raster === undefined) byId.delete(shape.id);
      else byId.set(shape.id, shape);
      for (const key of raster?.keys() ?? []) {
        pending.add(key);
        let shapes = index.get(key);
        if (shapes === undefined) index.set(key, (shapes = new Set()));
        shapes.add(shape);
      }
    };
    // A shape at a time, each a row at a time: a large one is rasterized over several slices, and shows what it
    // placed before until it is done.
    while (rasterizing !== undefined || queued.size > 0) {
      if (rasterizing === undefined) {
        const [shape] = queued;
        if (shape === undefined) break;
        queued.delete(shape);
        if (!connected(shape, container)) {
          place(shape, undefined);
          continue;
        }
        rasterizing = { shape, steps: Shapes.rasterizing(shape.tag ?? "", shape.props, transformOf(shape)) };
      }
      let step = rasterizing.steps.next();
      while (step.done !== true && !over()) step = rasterizing.steps.next();
      if (step.done !== true) {
        lastStats = { rasterized, composed: 0, sections: 0, blocks: 0, millis: clock() - started };
        return true;
      }
      place(rasterizing.shape, step.value);
      rasterizing = undefined;
      rasterized++;
    }
    for (const shape of requeued) for (const key of shape.raster?.keys() ?? []) pending.add(key);
    requeued.clear();
    let changes: Array<SectionChange> = [];
    let sections = 0;
    let blocks = 0;
    let composed = 0;
    const applyComposed = () => {
      if (changes.length > 0) apply(changes);
      sections += changes.length;
      changes = [];
    };
    // Chunk by chunk, a section's key ordering its chunk's sections together. In slices, each section is applied once
    // composed, and the slice ends with the section that took it past its time.
    const sliced = Number.isFinite(millis);
    for (const key of Array.sort(Array.fromIterable(pending), Order.Number)) {
      pending.delete(key);
      composed++;
      const change = compose(key);
      if (change !== undefined) {
        changes.push(change);
        blocks += change.changed.length;
      }
      if (sliced) {
        applyComposed();
        if (over()) break;
      }
    }
    applyComposed();
    if (rasterized + composed > 0) lastStats = { rasterized, composed, sections, blocks, millis: clock() - started };
    return queued.size > 0 || pending.size > 0;
  };

  /** Composes section `key` again; the change when it differs from the last commit. */
  const compose = (key: number): SectionChange | undefined => {
    const shapes = Array.sort(Array.fromIterable(index.get(key) ?? []), Order.mapInput(Order.Number, (shape: Node) => shape.order));
    const base = options?.base?.(key);
    const blocks = base === undefined ? new Uint16Array(Raster.cells) : base.slice();
    const owner = new Int32Array(Raster.cells);
    for (const shape of shapes) {
      const section = shape.raster?.get(key);
      if (section === undefined) continue;
      const masks = masksOf(shape);
      const { cells, values } = section;
      const id = shape.id;
      if (masks.length === 0 && Raster.isFull(section)) {
        blocks.set(values);
        owner.fill(id);
      } else if (masks.length === 0) {
        for (let at = 0; at < cells.length; at++) {
          const cell = cells[at];
          blocks[cell] = values[at];
          owner[cell] = id;
        }
      } else {
        for (let at = 0; at < cells.length; at++) {
          const cell = cells[at];
          const below = blocks[cell];
          if (!Array.every(masks, (test) => test(below))) continue;
          blocks[cell] = values[at];
          owner[cell] = id;
        }
      }
    }
    const previous = committed.get(key);
    const change = difference(key, previous, blocks);
    if (shapes.length === 0 && base === undefined) {
      committed.delete(key);
      owners.delete(key);
      index.delete(key);
    } else {
      // Unchanged blocks keep their array, so the platform can tell by identity that it wrote them already.
      if (change !== undefined || previous === undefined) committed.set(key, blocks);
      owners.set(key, owner);
    }
    return change;
  };

  const elementAt = (x: number, y: number, z: number): Node | undefined => {
    if (y < Raster.minY || y > Raster.maxY) return undefined;
    const owner = owners.get(Raster.keyOfBlock(x, y, z))?.[Raster.cellOf(x, y, z)];
    return owner === undefined || owner === 0 ? undefined : byId.get(owner);
  };

  return {
    host,
    container,
    blockAt: (x, y, z) => {
      const state = y < Raster.minY || y > Raster.maxY ? Block.none : committed.get(Raster.keyOfBlock(x, y, z))?.[Raster.cellOf(x, y, z)] ?? Block.none;
      return state === Block.none ? Block.air : state;
    },
    section: (key) => committed.get(key),
    rebase: (key) => {
      if (index.has(key)) compose(key);
    },
    sections: () => committed.keys(),
    elementAt,
    fire: (x, y, z, event, payload) => {
      for (let at = elementAt(x, y, z); at !== undefined; at = at.parent) {
        const handler = at.events?.handlers[event];
        if (at.events !== undefined && handler !== undefined) return at.events.dispatch(event, handler, payload);
      }
      return false;
    },
    move: (player, at) => {
      const before = inside.get(player) ?? new Set<Node>();
      const now = new Set<Node>();
      if (at !== undefined) {
        for (const zone of zones) {
          if (!connected(zone, container)) {
            if (zone.parent === undefined) zones.delete(zone);
            continue;
          }
          if (contains(zone, at)) now.add(zone);
        }
      }
      const send = (zone: Node, event: "enter" | "leave") => {
        const handler = zone.events?.handlers[event];
        if (zone.events !== undefined && handler !== undefined) zone.events.dispatch(event, handler, { player, position: at ?? { x: 0, y: 0, z: 0 } });
      };
      for (const zone of before) if (!now.has(zone)) send(zone, "leave");
      for (const zone of now) if (!before.has(zone)) send(zone, "enter");
      if (now.size === 0) inside.delete(player);
      else inside.set(player, now);
    },
    stats: () => lastStats,
    work,
  };
};

/**
 * What changed in section `key` from `before` to `after` (undefined: nothing placed, `Block.none` throughout), or
 * undefined when nothing did. Cells that became `Block.none` count: what was placed there went.
 */
export const difference = (key: number, before: Uint16Array | undefined, after: Uint16Array | undefined): SectionChange | undefined => {
  if (before === after) return undefined;
  let count = 0;
  for (let cell = 0; cell < Raster.cells; cell++) if ((after?.[cell] ?? Block.none) !== (before?.[cell] ?? Block.none)) count++;
  if (count === 0) return undefined;
  const changed = new Uint16Array(count);
  let at = 0;
  for (let cell = 0; cell < Raster.cells; cell++) if ((after?.[cell] ?? Block.none) !== (before?.[cell] ?? Block.none)) changed[at++] = cell;
  const [x, y, z] = Raster.sectionOf(key);
  return { key, x, y, z, blocks: after ?? new Uint16Array(Raster.cells), changed };
};

/** Whether the block `at` is in `zone`, its corners moved and turned by the regions around it. */
const contains = (zone: Node, at: World.Vec3): boolean => {
  const props = zone.props;
  if (!isZoneProps(props)) return false;
  const transform = transformOf(zone);
  const [ax, ay, az] = Raster.apply(transform, props.from.x, props.from.y, props.from.z);
  const [bx, by, bz] = Raster.apply(transform, props.to.x, props.to.y, props.to.z);
  return at.x >= Math.min(ax, bx) && at.x <= Math.max(ax, bx) && at.y >= Math.min(ay, by) && at.y <= Math.max(ay, by) && at.z >= Math.min(az, bz) && at.z <= Math.max(az, bz);
};

const connected = (at: Node, container: Node): boolean => {
  let up = at;
  while (up.parent !== undefined) up = up.parent;
  return up === container;
};

/** Where the regions around a shape put it: theirs composed, the outermost last. */
export const transformOf = (shape: Node): Raster.Transform => {
  let transform = Raster.identity;
  for (let up = shape.parent; up !== undefined; up = up.parent) {
    if (up.tag !== "region") continue;
    const props = up.props;
    if (!isRegionProps(props)) continue;
    const at = props.at ?? { x: 0, y: 0, z: 0 };
    // `mirror: "z"` is a mirror of x turned twice.
    const mirrored = props.mirror !== undefined;
    const turns = (props.turns ?? 0) + (props.mirror === "z" ? 2 : 0);
    transform = Raster.compose({ orientation: Block.orientation(turns, mirrored), x: at.x, y: at.y, z: at.z }, transform);
  }
  return transform;
};

/** The masks of the `replace` elements around a shape, compiled. */
const masksOf = (shape: Node): ReadonlyArray<(below: number) => boolean> => {
  const masks: Array<(below: number) => boolean> = [];
  for (let up = shape.parent; up !== undefined; up = up.parent) {
    if (up.tag !== "replace") continue;
    const mask = up.props["mask"];
    if (isMask(mask)) masks.push(maskTest(mask));
  }
  return masks;
};

/** Structural equality of plain data; typed arrays and anything else by identity. */
export const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && Array.every(a, (item, index) => same(item, b[index]));
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Record.keys(a);
  return keys.length === Record.keys(b).length && Array.every(keys, (key) => Record.has(b, key) && same(a[key], b[key]));
};

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
