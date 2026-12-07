import { Array } from "effect";
import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// A wall with depth: never a flat sheet of one block. Drawn in its own coordinates, `length` along x and `height` up,
// its face in the plane z = 0 toward +z (where people stand), its body behind; a region places and turns it. In each
// bay a blind arch is set back into the face, a pilaster stands proud between bays, a plinth runs along the foot and a
// course along the top, the stairs of each part sloping away from the face as rain would run.
//
//   h.region.at(-21, 64, 16).turn(3).children(Wall(h, { length: 113, height: 6, bay: 8 }))

export interface Props {
  readonly length: number;
  readonly height: number;
  /** Blocks from one pilaster to the next; no pilasters or blind arches without. */
  readonly bay?: number | undefined;
  /** Where the first pilaster stands, along x: 0 by default. */
  readonly offset?: number | undefined;
  readonly thickness?: number | undefined;
  readonly body?: Palette.Kit | undefined;
  /** The recesses and the plinth. */
  readonly trim?: Palette.Kit | undefined;
  /** The back of the blind arches; the trim by default. */
  readonly recess?: Material.Material | undefined;
  /** Pilasters; the trim by default. */
  readonly pilaster?: Palette.Kit | undefined;
  /** The band and cornice along the top; none without. */
  readonly course?: Palette.Kit | undefined;
}

const stair = (material: Material.Material, facing: string, half: "top" | "bottom"): Material.Material =>
  typeof material === "string" ? { id: material, properties: { facing, half } } : material;

export const Wall = <Msg>(h: World.H<Msg>, props: Props) => {
  const { length, height } = props;
  const last = length - 1, top = height - 1;
  const body = props.body ?? Palette.tuff;
  const trim = props.trim ?? Palette.polishedTuff;
  const pilaster = props.pilaster ?? trim;
  const thickness = props.thickness ?? 2;
  const bay = props.bay;
  const offset = props.offset ?? 0;
  const pilasters: Array<number> = [];
  if (bay !== undefined) for (let x = offset; x <= last; x += bay) pilasters.push(x);
  const arches = bay === undefined || height < 5 ? [] : Array.filter(pilasters, (x) => x + bay <= last);
  // A blind arch: the bay's middle, the rectangle below its springing and the half circle above.
  const radius = bay === undefined ? 0 : (bay - 3) / 2;
  const spring = Math.max(1, top - Math.ceil(radius + 0.5));
  const recess = props.recess ?? trim.block;
  return h.region(
    h.box.from(0, 0, -(thickness - 1)).to(last, top, 0).block(body.block),
    ...Array.flatMap(arches, (x) => {
      const middle = x + Math.floor(bay === undefined ? 0 : bay / 2);
      const left = Math.ceil(middle - radius), right = Math.floor(middle + radius);
      return [
        h.box.from(left, 1, -1).to(right, spring, -1).block(recess),
        h.arc.center(middle, spring, -1).radius(radius + 0.5).thickness(radius + 0.5).between(0, 180).along("z", 1).block(recess),
        h.box.from(left, 1, 0).to(right, spring, 0).block("minecraft:air"),
        h.arc.center(middle, spring, 0).radius(radius + 0.5).thickness(radius + 0.5).between(0, 180).along("z", 1).block("minecraft:air"),
        h.arc.center(middle, spring, 0).radius(radius + 1.5).thickness(1).between(0, 180).along("z", 1).block(trim.block),
      ];
    }),
    // The plinth: a polished foot, sloped on top.
    h.box.from(0, 0, 1).to(last, 0, 1).block(trim.block),
    h.box.from(0, 1, 1).to(last, 1, 1).block(stair(trim.stairs, "north", "bottom")),
    ...Array.flatMap(pilasters, (x) => [
      h.box.from(x, 1, 1).to(x, top - 1, 1).block(pilaster.block),
      h.box.from(x, top, 1).to(x, top, 1).block(stair(pilaster.stairs, "north", "top")),
    ]),
    props.course === undefined ? [] : [
      h.box.from(0, top, 0).to(last, top, 0).block(props.course.block),
      h.box.from(0, top, 1).to(last, top, 1).block(stair(props.course.stairs, "north", "top")),
    ],
  );
};
