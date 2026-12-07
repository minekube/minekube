import { Array } from "effect";
import type * as Door from "../kit/Door.ts";
import type * as World from "../world/World.ts";
import { Arch } from "./arch.ts";
import * as Palette from "./palette.ts";

// The iron-and-glass station: tuff brick walls with blind arches and a copper course, aged copper ribs over clear
// glass, pale stone floors with dark inlay, dark oak and bright copper close to the hand. What a hall drawn in it
// chooses; `Wall`, `Roof`, `Arch`, `Pillar`, `Window` and `Stair` draw the shapes.

/** The choices of the style, for the detail components. */
export const wall = { body: Palette.tuff, trim: Palette.polishedTuff, recess: "minecraft:polished_deepslate", pilaster: Palette.agedCopper, course: Palette.agedCopper } as const;
export const roof = { rib: Palette.agedCopper, glass: Palette.glass, bulb: Palette.bulb } as const;
export const floor = { surface: Palette.paleFloor, inlay: Palette.darkInlay, edge: "minecraft:smooth_stone", line: "minecraft:yellow_concrete" } as const;

/**
 * A station door drawn for the `Door` behaviour: an arch framed in bright copper, two leaves of glass in copper
 * mullions that are gone when it is open. In wall coordinates (face at z = 0, toward +z): `x` the middle, `y` the
 * sill, `width` odd and at least 3.
 */
export const door = <Msg>(h: World.H<Msg>, parts: Door.Parts<Msg>, at: { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly depth: number }) => {
  const { x, y, width, height } = at;
  const half = (width - 1) / 2;
  return h.region(
    parts.frame(h.region(Arch(h, { ...at, frame: Palette.brightCopper }))),
    parts.open ? [] : parts.panel(h.region(
      h.box.from(x - half, y, 0).to(x + half, y + height - 1, 0).block(Palette.glass),
      h.box.from(x - half, y, 0).to(x - half, y + height - 1, 0).block(Palette.brightCopper.block),
      h.box.from(x + half, y, 0).to(x + half, y + height - 1, 0).block(Palette.brightCopper.block),
      h.box.from(x, y, 0).to(x, y + height - 1, 0).block(Palette.brightCopper.block),
      h.box.from(x - half, y + Math.floor(height / 2), 0).to(x + half, y + Math.floor(height / 2), 0).block(Palette.brightCopper.block),
      h.arc.center(x, y + height - 1, 0).radius(half + 0.5).thickness(half + 0.5).between(0, 180).along("z", 1).block(Palette.glass),
      ...Array.map([-1, 1], (side) => h.arc.center(x, y + height - 1, 0).radius(half + 0.5).thickness(1).between(side < 0 ? 90 : 0, side < 0 ? 180 : 90).along("z", 1).block(Palette.brightCopper.block)),
    )),
  );
};

/** A ticket kiosk, 3 by 3: a dark oak counter on three sides, a copper roof on corner posts. `x`, `y`, `z` its middle at floor level. */
export const kiosk = <Msg>(h: World.H<Msg>, at: { readonly x: number; readonly y: number; readonly z: number }) => {
  const { x, y, z } = at;
  return h.region(
    h.box.from(x - 1, y, z - 1).to(x + 1, y, z + 1).fill("walls").block(Palette.darkOak.block),
    h.box.from(x - 1, y + 1, z - 1).to(x + 1, y + 1, z + 1).fill("walls").block({ id: "minecraft:dark_oak_slab", properties: { type: "bottom" } }),
    h.block.at(x, y, z + 1).block("minecraft:air"),
    h.block.at(x, y + 1, z + 1).block("minecraft:air"),
    ...Array.flatMap([-1, 1], (dx) => Array.map([-1, 1], (dz) => h.box.from(x + dx, y + 2, z + dz).to(x + dx, y + 3, z + dz).block("minecraft:dark_oak_fence"))),
    h.box.from(x - 2, y + 4, z - 2).to(x + 2, y + 4, z + 2).block(Palette.brightCopper.slab),
    h.box.from(x - 1, y + 4, z - 1).to(x + 1, y + 4, z + 1).block(Palette.brightCopper.block),
    h.block.at(x, y + 3, z).block(Palette.bulb),
  );
};
