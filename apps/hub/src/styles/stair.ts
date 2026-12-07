import { Array } from "effect";
import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// A flight of steps climbing toward +z, `width` wide along x from `x`, `rise` steps from `y` at `z`, filled below.
//
//   Stair(h, { x: -2, y: 64, z: 10, width: 5, rise: 3 })

export interface Props {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly width: number;
  readonly rise: number;
  readonly kit?: Palette.Kit | undefined;
}

const stair = (material: Material.Material, facing: string): Material.Material =>
  typeof material === "string" ? { id: material, properties: { facing, half: "bottom" } } : material;

export const Stair = <Msg>(h: World.H<Msg>, props: Props) => {
  const { x, y, z, width, rise } = props;
  const kit = props.kit ?? Palette.polishedTuff;
  return h.region(
    ...Array.flatMap(Array.range(0, rise - 1), (step) => [
      step > 0 && h.box.from(x, y, z + step).to(x + width - 1, y + step - 1, z + step).block(kit.block),
      h.box.from(x, y + step, z + step).to(x + width - 1, y + step, z + step).block(stair(kit.stairs, "south")),
    ]),
  );
};
