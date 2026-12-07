import { Array, Record, Schema } from "effect";
import * as Block from "./Block.ts";
import * as Material from "./Material.ts";
import * as Raster from "./Raster.ts";
import * as World from "./World.ts";

// Rasterizing: each shape's props, as data, to the blocks it places, a pure function the host calls once per change
// of a shape's props or of the regions around it. Curves are sampled sixteen times per block and, where a block is
// only partly inside, take stairs or slabs facing the right way, so a vault's silhouette steps smoothly.

const isBlock = Schema.is(World.BlockProps);
const isBox = Schema.is(World.BoxProps);
const isLine = Schema.is(World.LineProps);
const isCylinder = Schema.is(World.CylinderProps);
const isArc = Schema.is(World.ArcProps);
const isVault = Schema.is(World.VaultProps);
const isStructure = Schema.is(World.StructureProps);

/** A shape's props that do not say what its tag needs. */
export class InvalidShape extends Schema.TaggedError<InvalidShape, { readonly brand: unique symbol }>()("InvalidShape", { tag: Schema.String, props: Schema.Array(Schema.String) }) {
  override get message() {
    return `<${this.tag}> lacks props it needs or has some of the wrong kind; it has ${Array.join(this.props, ", ")}`;
  }
}

type V = World.Vec3;

/** A shape's rasterizing, a row at a time. */
type Steps = Generator<void, void>;

const bounds = (a: V, b: V): Material.Bounds => ({
  min: [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z)],
  max: [Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z)],
});

/** `local`, the bounds a shape covers in its own coordinates, in the world's, so gradients run where it stands. */
const worldBounds = (writer: Raster.Writer, local: Material.Bounds): Material.Bounds => {
  const [ax, ay, az] = Raster.apply(writer.transform, local.min[0], local.min[1], local.min[2]);
  const [bx, by, bz] = Raster.apply(writer.transform, local.max[0], local.max[1], local.max[2]);
  return bounds({ x: ax, y: ay, z: az }, { x: bx, y: by, z: bz });
};

function* box(writer: Raster.Writer, props: typeof World.BoxProps.Type): Steps {
  const { min, max } = bounds(props.from, props.to);
  const fill = props.fill ?? "solid";
  if (fill === "solid" && !Material.isPalette(props.block)) {
    const state = Block.turnState(writer.transform.orientation, Block.intern(props.block));
    yield* writer.fill(Raster.apply(writer.transform, min[0], min[1], min[2]), Raster.apply(writer.transform, max[0], max[1], max[2]), state);
    return;
  }
  const pick = Material.picker(props.block, worldBounds(writer, { min, max }));
  for (let y = min[1]; y <= max[1]; y++) {
    const yEdge = y === min[1] || y === max[1];
    for (let z = min[2]; z <= max[2]; z++) {
      const zEdge = z === min[2] || z === max[2];
      for (let x = min[0]; x <= max[0]; x++) {
        const xEdge = x === min[0] || x === max[0];
        const shell = xEdge || zEdge || yEdge;
        if (fill === "solid" || (fill === "hollow" && shell) || (fill === "walls" && (xEdge || zEdge)) || (fill === "edges" && Number(xEdge) + Number(yEdge) + Number(zEdge) >= 2)) {
          writer.paint(x, y, z, pick);
        } else if (fill === "hollow") writer.place(x, y, z, Block.air);
      }
      yield;
    }
  }
}

function* line(writer: Raster.Writer, props: typeof World.LineProps.Type): Steps {
  const { from, to } = props;
  const pick = Material.picker(props.block, worldBounds(writer, bounds(from, to)));
  const steps = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y), Math.abs(to.z - from.z));
  for (let step = 0; step <= steps; step++) {
    const t = steps === 0 ? 0 : step / steps;
    writer.paint(Math.round(from.x + (to.x - from.x) * t), Math.round(from.y + (to.y - from.y) * t), Math.round(from.z + (to.z - from.z) * t), pick);
    if (step % 64 === 63) yield;
  }
}

function* cylinder(writer: Raster.Writer, props: typeof World.CylinderProps.Type): Steps {
  const { center, radius, height } = props;
  const axis = props.axis ?? "y";
  const inner = props.thickness === undefined ? -1 : radius - props.thickness;
  const reach = Math.ceil(radius);
  // In the cylinder's own frame: a and b across the disc, h along the axis.
  const at = (a: number, b: number, h: number): readonly [number, number, number] =>
    axis === "y" ? [center.x + a, center.y + h, center.z + b] : axis === "x" ? [center.x + h, center.y + a, center.z + b] : [center.x + a, center.y + b, center.z + h];
  const [x0, y0, z0] = at(-reach, -reach, 0);
  const [x1, y1, z1] = at(reach, reach, Math.max(0, height - 1));
  const pick = Material.picker(props.block, worldBounds(writer, bounds({ x: x0, y: y0, z: z0 }, { x: x1, y: y1, z: z1 })));
  for (let h = 0; h < height; h++) {
    for (let a = -reach; a <= reach; a++) {
      for (let b = -reach; b <= reach; b++) {
        const distance = Math.hypot(a, b);
        if (distance > radius || (inner >= 0 && distance <= inner)) continue;
        const [x, y, z] = at(a, b, h);
        writer.paint(x, y, z, pick);
      }
      yield;
    }
  }
}

/** A curve's cross-section: whether the point `u` across, `v` up from the center lies inside its shell. */
type Inside = (u: number, v: number) => boolean;

/**
 * The shell between the curve's outer surface (`across` from the center, `rise` up) and the surface `thickness`
 * within it, from angle `from` to `to` in degrees.
 */
const profileShell = (profile: World.Profile, across: number, rise: number, thickness: number, from: number, to: number): Inside => {
  const angleOk = (u: number, v: number) => {
    if (from <= 0 && to >= 180) return v >= 0;
    const angle = (Math.atan2(v, u) * 180) / Math.PI;
    return angle >= from && angle <= to;
  };
  if (profile === "pointed" && rise > across) {
    // Two circles through the springing points that meet at the crown: radius R about a center `across - R` from
    // the middle, on the other side.
    const radius = (rise * rise + across * across) / (2 * across);
    const shift = radius - across;
    return (u, v) => {
      if (v < 0 || !angleOk(u, v)) return false;
      const distance = Math.hypot(Math.abs(u) + shift, v);
      return distance <= radius && distance > radius - thickness;
    };
  }
  const ia = across - thickness, ib = rise - thickness;
  return (u, v) => {
    if (!angleOk(u, v)) return false;
    const outer = (u / across) ** 2 + (v / rise) ** 2;
    if (outer > 1) return false;
    return ia <= 0 || ib <= 0 || (u / ia) ** 2 + (v / ib) ** 2 >= 1;
  };
};

/** Sixteen samples per block: four per quarter, so a quarter counts 0 to 4. */
const samples = [0.125, 0.375, 0.625, 0.875];

/**
 * Rasterizes a curved shell in the plane of `u` (across, toward +x or +z) and `v` (up), from `uFrom` to `uTo` and
 * `vFrom` to `vTo` in blocks, `inside` the shell measured from (`uCenter`, `vCenter`) in continuous coordinates.
 * `put` places the block at cell `u`, `v`: a full block, or with smoothing a stair or slab where only part is inside.
 */
function* curve(
  range: { readonly uFrom: number; readonly uTo: number; readonly vFrom: number; readonly vTo: number; readonly uCenter: number; readonly vCenter: number },
  inside: Inside,
  smoothing: boolean,
  put: (u: number, v: number, kind: "full" | "bottom" | "top" | { readonly half: "bottom" | "top"; readonly toward: 1 | -1 }) => void,
): Steps {
  for (let v = range.vFrom; v <= range.vTo; v++) {
    yield;
    for (let u = range.uFrom; u <= range.uTo; u++) {
      // Quarters: bottom left, bottom right, top left, top right (left is toward -u).
      const quarters = [0, 0, 0, 0];
      let total = 0;
      for (let sv = 0; sv < 4; sv++) {
        for (let su = 0; su < 4; su++) {
          if (!inside(u + samples[su] - range.uCenter, v + samples[sv] - range.vCenter)) continue;
          total++;
          quarters[(sv >= 2 ? 2 : 0) + (su >= 2 ? 1 : 0)]++;
        }
      }
      if (total === 0) continue;
      if (!smoothing) {
        if (total >= 8) put(u, v, "full");
        continue;
      }
      if (total >= 14) {
        put(u, v, "full");
        continue;
      }
      const [bl, br, tl, tr] = Array.map(quarters, (count) => count >= 2);
      const filled = Number(bl) + Number(br) + Number(tl) + Number(tr);
      if (filled === 4) put(u, v, "full");
      else if (filled === 3) {
        // A stair: its full half, and the step on the side whose quarter is filled.
        if (!tl) put(u, v, { half: "bottom", toward: 1 });
        else if (!tr) put(u, v, { half: "bottom", toward: -1 });
        else if (!bl) put(u, v, { half: "top", toward: 1 });
        else put(u, v, { half: "top", toward: -1 });
      } else if (filled === 2) {
        if (bl && br) put(u, v, "bottom");
        else if (tl && tr) put(u, v, "top");
        else if (total >= 8) put(u, v, "full");
      } else if (filled === 1 && total >= 3) put(u, v, bl || br ? "bottom" : "top");
    }
  }
}

const facings = { x: { 1: "east", [-1]: "west" }, z: { 1: "south", [-1]: "north" } } as const;

/** A curve's blocks in the plane across `axis`: the full block, stairs and slabs, picked at world positions. */
const curvePlacer = (writer: Raster.Writer, across: "x" | "z", block: Material.MaterialData, smoothing: typeof World.Smoothing.Type | undefined, area: Material.Bounds) => {
  const full = Material.picker(block, area);
  const stairs = smoothing?.stairs === undefined ? undefined : Material.picker(smoothing.stairs, area);
  const slab = smoothing?.slab === undefined ? undefined : Material.picker(smoothing.slab, area);
  return (x: number, y: number, z: number, kind: Parameters<Parameters<typeof curve>[3]>[2]) => {
    if (kind === "full") return writer.paint(x, y, z, full);
    if (kind === "bottom" || kind === "top") {
      if (slab === undefined) return kind === "bottom" && stairs === undefined ? writer.paint(x, y, z, full) : undefined;
      return writer.paint(x, y, z, (wx, wy, wz) => Block.withProperties(slab(wx, wy, wz), { type: kind }));
    }
    if (stairs === undefined) return writer.paint(x, y, z, full);
    const facing = facings[across][kind.toward];
    // The stair is placed in the shape's own orientation; the writer turns it with the region.
    writer.place(x, y, z, Block.withProperties(stairs(writer.worldX(x, z), y + writer.transform.y, writer.worldZ(x, z)), { facing, half: kind.half }));
  };
};

function* arc(writer: Raster.Writer, props: typeof World.ArcProps.Type): Steps {
  const { center, radius } = props;
  const rise = props.rise ?? radius;
  const length = Math.max(1, props.length ?? 1);
  // The plane is across the other horizontal axis: an arc along z is drawn across x.
  const across = props.axis === "z" ? "x" : "z";
  const inside = profileShell(props.profile ?? "round", radius, rise, props.thickness ?? 1, props.from ?? 0, props.to ?? 180);
  const uCenter = (across === "x" ? center.x : center.z) + 0.5;
  const vCenter = center.y;
  const reach = Math.ceil(Math.max(radius, rise)) + 1;
  const along0 = props.axis === "z" ? center.z : center.x;
  const local = across === "x"
    ? bounds({ x: center.x - reach, y: center.y - reach, z: along0 }, { x: center.x + reach, y: center.y + reach, z: along0 + length - 1 })
    : bounds({ x: along0, y: center.y - reach, z: center.z - reach }, { x: along0 + length - 1, y: center.y + reach, z: center.z + reach });
  const place = curvePlacer(writer, across, props.block, props.smoothing, worldBounds(writer, local));
  const uMid = across === "x" ? center.x : center.z;
  yield* curve(
    { uFrom: uMid - reach, uTo: uMid + reach, vFrom: center.y - reach, vTo: center.y + reach, uCenter, vCenter },
    inside,
    props.smoothing !== undefined,
    (u, v, kind) => {
      for (let along = along0; along < along0 + length; along++) {
        if (across === "x") place(u, v, along, kind);
        else place(along, v, u, kind);
      }
    },
  );
};

function* vault(writer: Raster.Writer, props: typeof World.VaultProps.Type): Steps {
  const { min, max } = bounds(props.from, props.to);
  const spanX = max[0] - min[0] + 1, spanZ = max[2] - min[2] + 1;
  const axis = props.axis ?? (spanZ >= spanX ? "z" : "x");
  const across = axis === "z" ? "x" : "z";
  const uFrom = across === "x" ? min[0] : min[2];
  const uTo = across === "x" ? max[0] : max[2];
  const half = (uTo - uFrom + 1) / 2;
  const rise = props.rise ?? half;
  const inside = profileShell(props.profile ?? "round", half, rise, props.thickness ?? 1, 0, 180);
  const top = min[1] + Math.ceil(rise);
  const place = curvePlacer(writer, across, props.block, props.smoothing, worldBounds(writer, { min, max: [max[0], top, max[2]] }));
  const alongFrom = axis === "z" ? min[2] : min[0];
  const alongTo = axis === "z" ? max[2] : max[0];
  yield* curve(
    { uFrom, uTo, vFrom: min[1], vTo: top, uCenter: uFrom + half, vCenter: min[1] },
    inside,
    props.smoothing !== undefined,
    (u, v, kind) => {
      for (let along = alongFrom; along <= alongTo; along++) {
        if (across === "x") place(u, v, along, kind);
        else place(along, v, u, kind);
      }
    },
  );
};

function* structure(writer: Raster.Writer, props: typeof World.StructureProps.Type): Steps {
  const { at, structure: data } = props;
  const { x: sx, y: sy, z: sz } = data.size;
  const states = Array.map(data.palette, (state) => Block.internKey(state));
  const air = props.air === true;
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const entry = data.blocks[(y * sz + z) * sx + x] ?? 0;
        if (entry === 0) continue;
        const state = states[entry - 1] ?? Block.air;
        if (state === Block.air && !air) continue;
        writer.place(at.x + x, at.y + y, at.z + z, state);
      }
      yield;
    }
  }
}

/**
 * The blocks the shape `tag` with `props` places, moved and turned by `transform`, worked out a row or a section at
 * a time: each step is short, so a host can stop between them and go on later (`Host.Options.onWork`).
 */
export function* rasterizing(tag: string, props: Readonly<Record<string, unknown>>, transform: Raster.Transform): Generator<void, Raster.Raster> {
  const writer = new Raster.Writer(transform);
  if (tag === "block" && isBlock(props)) writer.paint(props.position.x, props.position.y, props.position.z, Material.picker(props.block, worldBounds(writer, bounds(props.position, props.position))));
  else if (tag === "box" && isBox(props)) yield* box(writer, props);
  else if (tag === "line" && isLine(props)) yield* line(writer, props);
  else if (tag === "cylinder" && isCylinder(props)) yield* cylinder(writer, props);
  else if (tag === "arc" && isArc(props)) yield* arc(writer, props);
  else if (tag === "vault" && isVault(props)) yield* vault(writer, props);
  else if (tag === "structure" && isStructure(props)) yield* structure(writer, props);
  else throw InvalidShape.make({ tag, props: Record.keys(props) });
  return yield* writer.finish();
}

/** The blocks the shape `tag` with `props` places, moved and turned by `transform`, at once. */
export const rasterize = (tag: string, props: Readonly<Record<string, unknown>>, transform: Raster.Transform): Raster.Raster => {
  const steps = rasterizing(tag, props, transform);
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
};
