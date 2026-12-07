import * as Block from "./Block.ts";

// Rasters: what a shape places, as sparse, palette-indexed 16 x 16 x 16 sections, the unit chunks store blocks in and
// the platform patches. A section's cells are numbered `(y * 16 + z) * 16 + x`, as Minecraft numbers them; its values
// are interned block states (`Block.intern`), 0 where the shape places nothing.

/** Sections are keyed by one number, so maps of them hash cheaply: x and z within ±2^20 sections, y within ±32. */
const offset = 1 << 20;
const span = 1 << 21;

/** The blocks a world may have on the y axis: 32 sections either side of 0, more than any dimension allows. */
export const minY = -32 * 16;
export const maxY = 32 * 16 - 1;

/** The key of a section; a section outside the y range (`minY`, `maxY`) has none. */
export const sectionKey = (sx: number, sy: number, sz: number): number => {
  if (sy < -32 || sy > 31) throw new RangeError(`section y ${sy} is outside -32 to 31`);
  return ((sx + offset) * span + (sz + offset)) * 64 + (sy + 32);
};

/** The section coordinates of `key`. */
export const sectionOf = (key: number): readonly [number, number, number] => {
  const sy = (key % 64) - 32;
  const rest = Math.floor(key / 64);
  return [Math.floor(rest / span) - offset, sy, (rest % span) - offset];
};

/** The section a block is in. */
export const keyOfBlock = (x: number, y: number, z: number): number => sectionKey(x >> 4, y >> 4, z >> 4);

/** The cell of a block within its section. */
export const cellOf = (x: number, y: number, z: number): number => ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);

export const cells = 4096;

/** What a shape places in one section: the cells, in increasing order, and the state at each. */
export interface SectionRaster {
  readonly cells: Uint16Array;
  readonly values: Uint16Array;
}

/** What a shape places, by section. */
export type Raster = ReadonlyMap<number, SectionRaster>;

export const empty: Raster = new Map();

/** Every cell of a section, in order: the cells of a section a shape fills, shared by all of them. */
const everyCell = Uint16Array.from({ length: cells }, (_, cell) => cell);
const uniform = new Map<number, Uint16Array>();
/** A section a shape fills with one state, shared by all that do: nothing may write to it. */
const filled = (state: number): SectionRaster => {
  let values = uniform.get(state);
  if (values === undefined) uniform.set(state, (values = new Uint16Array(cells).fill(state)));
  return { cells: everyCell, values };
};

/** Whether `section` places a block in every cell. */
export const isFull = (section: SectionRaster): boolean => section.cells.length === cells;

/** How many blocks `raster` places. */
export const size = (raster: Raster): number => {
  let total = 0;
  for (const section of raster.values()) total += section.cells.length;
  return total;
};

/**
 * Where a region puts what it holds: a mirror and quarter turns on the horizontal plane (`Block.Orientation`), then a
 * move by `x`, `y`, `z`. Its blocks turn with it.
 */
export interface Transform {
  readonly orientation: Block.Orientation;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export const identity: Transform = { orientation: Block.identity, x: 0, y: 0, z: 0 };

/** `outer` after `inner`. */
export const compose = (outer: Transform, inner: Transform): Transform => {
  const [x, z] = Block.turn(outer.orientation, inner.x, inner.z);
  return { orientation: Block.compose(outer.orientation, inner.orientation), x: x + outer.x, y: inner.y + outer.y, z: z + outer.z };
};

/** Where `transform` takes the block at `x`, `y`, `z`. */
export const apply = (transform: Transform, x: number, y: number, z: number): readonly [number, number, number] => {
  const [tx, tz] = Block.turn(transform.orientation, x, z);
  return [tx + transform.x, y + transform.y, tz + transform.z];
};

/**
 * Collects what a shape places, in its own coordinates, into a raster in the world's: each block moved and turned by
 * the transform. A later write to a cell replaces an earlier one, as later shapes paint over earlier ones.
 */
export class Writer {
  private readonly dense = new Map<number, Uint16Array>();
  /** Sections filled whole with one state, kept as that state until a write needs their cells. */
  private readonly full = new Map<number, number>();
  private lastKey = -1;
  private last: Uint16Array | undefined;
  private readonly orientation: Block.Orientation;
  private readonly turns: number;
  private readonly mirrored: boolean;

  constructor(readonly transform: Transform) {
    this.orientation = transform.orientation;
    this.turns = Block.turnsOf(transform.orientation);
    this.mirrored = Block.mirroredOf(transform.orientation);
  }

  /** The world position of the shape's block at `x`, `z` (y only moves). */
  worldX(x: number, z: number): number {
    const px = this.mirrored ? -x : x;
    return (this.turns === 0 ? px : this.turns === 1 ? -z : this.turns === 2 ? -px : z) + this.transform.x;
  }

  worldZ(x: number, z: number): number {
    const px = this.mirrored ? -x : x;
    return (this.turns === 0 ? z : this.turns === 1 ? px : this.turns === 2 ? -z : -px) + this.transform.z;
  }

  /** Places `state`, as the shape names it, at its block `x`, `y`, `z`. */
  place(x: number, y: number, z: number, state: number): void {
    this.put(this.worldX(x, z), y + this.transform.y, this.worldZ(x, z), Block.turnState(this.orientation, state));
  }

  /** Places what `pick` chooses at the world position of the shape's block `x`, `y`, `z`. */
  paint(x: number, y: number, z: number, pick: (x: number, y: number, z: number) => number): void {
    const wx = this.worldX(x, z), wy = y + this.transform.y, wz = this.worldZ(x, z);
    this.put(wx, wy, wz, Block.turnState(this.orientation, pick(wx, wy, wz)));
  }

  /** Places `state`, already in the world's orientation, at the world position `x`, `y`, `z`. */
  put(x: number, y: number, z: number, state: number): void {
    // Beyond the y range nothing is placed: a box reaching past it stops there.
    if (state === Block.none || y < minY || y > maxY) return;
    const key = sectionKey(x >> 4, y >> 4, z >> 4);
    const section = this.lastKey === key && this.last !== undefined ? this.last : this.cellsOf(key);
    this.lastKey = key;
    this.last = section;
    section[((y & 15) << 8) | ((z & 15) << 4) | (x & 15)] = state;
  }

  /** The cells of section `key`, to write to. */
  private cellsOf(key: number): Uint16Array {
    let section = this.dense.get(key);
    if (section === undefined) {
      const state = this.full.get(key);
      section = state === undefined ? new Uint16Array(cells) : new Uint16Array(cells).fill(state);
      this.full.delete(key);
      this.dense.set(key, section);
    }
    return section;
  }

  /**
   * Places `state`, already in the world's orientation, in every block from the world position `from` to `to`, both
   * included: a section it covers whole is kept as that one state, and the rest is filled a row at a time.
   */
  *fill(from: readonly [number, number, number], to: readonly [number, number, number], state: number): Generator<void, void> {
    if (state === Block.none) return;
    const [x0, z0] = [Math.min(from[0], to[0]), Math.min(from[2], to[2])];
    const [x1, z1] = [Math.max(from[0], to[0]), Math.max(from[2], to[2])];
    const y0 = Math.max(minY, Math.min(from[1], to[1])), y1 = Math.min(maxY, Math.max(from[1], to[1]));
    this.lastKey = -1;
    this.last = undefined;
    for (let sy = y0 >> 4; sy <= y1 >> 4; sy++) {
      const ya = Math.max(y0, sy * 16) & 15, yb = Math.min(y1, sy * 16 + 15) & 15;
      for (let sz = z0 >> 4; sz <= z1 >> 4; sz++) {
        const za = Math.max(z0, sz * 16) & 15, zb = Math.min(z1, sz * 16 + 15) & 15;
        for (let sx = x0 >> 4; sx <= x1 >> 4; sx++) {
          const xa = Math.max(x0, sx * 16) & 15, xb = Math.min(x1, sx * 16 + 15) & 15;
          const key = sectionKey(sx, sy, sz);
          if (ya === 0 && yb === 15 && za === 0 && zb === 15 && xa === 0 && xb === 15) {
            this.dense.delete(key);
            this.full.set(key, state);
            continue;
          }
          const section = this.cellsOf(key);
          for (let y = ya; y <= yb; y++) for (let z = za; z <= zb; z++) section.fill(state, (y << 8) | (z << 4) | xa, ((y << 8) | (z << 4) | xb) + 1);
          yield;
        }
      }
    }
  }

  /** The raster written so far, sparse, a section at a time. */
  *finish(): Generator<void, Raster> {
    const out = new Map<number, SectionRaster>();
    for (const [key, state] of this.full) out.set(key, filled(state));
    for (const [key, dense] of this.dense) {
      let count = 0;
      for (let cell = 0; cell < cells; cell++) if (dense[cell] !== 0) count++;
      if (count === 0) continue;
      const cellsOut = new Uint16Array(count);
      const values = new Uint16Array(count);
      let at = 0;
      for (let cell = 0; cell < cells; cell++) {
        const value = dense[cell] ?? 0;
        if (value === 0) continue;
        cellsOut[at] = cell;
        values[at] = value;
        at++;
      }
      out.set(key, { cells: cellsOut, values });
      yield;
    }
    return out;
  }
}
