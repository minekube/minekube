import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// An arched opening through a wall: cut through its whole thickness, framed by a ring of voussoirs one block proud of
// the face with a keystone at the crown, and the jambs below. In the wall's coordinates (face at z = 0, toward +z):
// `x` is the middle of the opening, `y` its sill, `width` odd.
//
//   Arch(h, { x: 8, y: 0, width: 5, height: 6, depth: 3 })

export interface Props {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  /** To the springing line; the half circle rises above it. */
  readonly height: number;
  /** How deep it cuts behind the face. */
  readonly depth: number;
  readonly frame?: Palette.Kit | undefined;
  readonly keystone?: Material.Material | undefined;
  /** What fills the opening: air by default. */
  readonly fill?: Material.Material | undefined;
}

export const Arch = <Msg>(h: World.H<Msg>, props: Props) => {
  const { x, y, width, height, depth } = props;
  const half = (width - 1) / 2;
  const frame = props.frame ?? Palette.brightCopper;
  const spring = y + height - 1;
  const crown = spring + Math.round(half + 1.5);
  const fill = props.fill ?? "minecraft:air";
  return h.region(
    // The cut, square below and round above.
    h.box.from(x - half, y, -(depth - 1)).to(x + half, spring, 0).block(fill),
    h.arc.center(x, spring, -(depth - 1)).radius(half + 0.5).thickness(half + 0.5).between(0, 180).along("z", depth).block(fill),
    // Jambs and the ring of voussoirs, a block proud of the face.
    h.box.from(x - half - 1, y, 1).to(x - half - 1, spring, 1).block(frame.block),
    h.box.from(x + half + 1, y, 1).to(x + half + 1, spring, 1).block(frame.block),
    h.arc.center(x, spring, 1).radius(half + 1.5).thickness(1).between(0, 180).along("z", 1).block(frame.block).smooth(frame.stairs, frame.slab),
    h.block.at(x, crown, 1).block(props.keystone ?? "minecraft:chiseled_copper"),
  );
};
