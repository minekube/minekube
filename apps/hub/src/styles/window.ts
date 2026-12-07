import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// A framed window in a wall's face (the plane z = 0, toward +z): a frame around the opening, glass set a block back,
// a mullion and a transom where it is large, a sill below sloping out. `x`, `y` is the opening's lower left.
//
//   Window(h, { x: 2, y: 6, width: 4, height: 6 })

export interface Props {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly frame?: Palette.Kit | undefined;
  readonly glass?: Material.Material | undefined;
}

const stair = (material: Material.Material, facing: string, half: "top" | "bottom"): Material.Material =>
  typeof material === "string" ? { id: material, properties: { facing, half } } : material;

export const Window = <Msg>(h: World.H<Msg>, props: Props) => {
  const { x, y, width, height } = props;
  const frame = props.frame ?? Palette.agedCopper;
  const right = x + width - 1, top = y + height - 1;
  return h.region(
    h.box.from(x - 1, y - 1, 0).to(right + 1, top + 1, 0).fill("walls").block(frame.block),
    h.box.from(x, y, 0).to(right, top, 0).block("minecraft:air"),
    h.box.from(x, y, -1).to(right, top, -1).block(props.glass ?? Palette.glass),
    width >= 4 ? h.box.from(x + Math.floor(width / 2), y, -1).to(x + Math.floor(width / 2), top, -1).block(frame.block) : [],
    height >= 5 ? h.box.from(x, y + Math.floor(height * 0.66), -1).to(right, y + Math.floor(height * 0.66), -1).block(frame.block) : [],
    h.box.from(x - 1, y - 1, 1).to(right + 1, y - 1, 1).block(stair(frame.stairs, "north", "top")),
  );
};
