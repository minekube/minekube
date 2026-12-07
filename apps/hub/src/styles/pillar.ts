import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// A square pillar with a base and a capital: stairs around its foot sloping out, upside-down stairs around its head.
// `x`, `y`, `z` is the middle of its foot; `size` odd.
//
//   Pillar(h, { x: 0, y: 64, z: 0, height: 8, size: 1, kit: Palette.agedCopper })

export interface Props {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly height: number;
  readonly size?: number | undefined;
  readonly kit?: Palette.Kit | undefined;
  /** The base and capital, the shaft's kit by default. */
  readonly trim?: Palette.Kit | undefined;
}

const stair = (material: Material.Material, facing: string, half: "top" | "bottom"): Material.Material =>
  typeof material === "string" ? { id: material, properties: { facing, half } } : material;

export const Pillar = <Msg>(h: World.H<Msg>, props: Props) => {
  const { x, y, z, height } = props;
  const half = ((props.size ?? 1) - 1) / 2;
  const kit = props.kit ?? Palette.polishedTuff;
  const trim = props.trim ?? kit;
  const top = y + height - 1;
  // A ring of stairs one block out from the shaft, each facing it.
  const ring = (at: number, halfOf: "top" | "bottom") => [
    h.box.from(x - half, at, z - half - 1).to(x + half, at, z - half - 1).block(stair(trim.stairs, "south", halfOf)),
    h.box.from(x - half, at, z + half + 1).to(x + half, at, z + half + 1).block(stair(trim.stairs, "north", halfOf)),
    h.box.from(x - half - 1, at, z - half).to(x - half - 1, at, z + half).block(stair(trim.stairs, "east", halfOf)),
    h.box.from(x + half + 1, at, z - half).to(x + half + 1, at, z + half).block(stair(trim.stairs, "west", halfOf)),
  ];
  return h.region(
    h.box.from(x - half, y, z - half).to(x + half, top, z + half).block(kit.block),
    ...ring(y, "bottom"),
    ...ring(top, "top"),
  );
};
