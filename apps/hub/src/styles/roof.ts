import { Array } from "effect";
import type * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import * as Palette from "./palette.ts";

// An iron-and-glass barrel roof: a shell of glass, ribs across it every bay standing proud inside, their curves
// smoothed with stairs and slabs, purlins along it at even angles, a lit bulb at each rib's foot. In its own
// coordinates: the crown over x = 0, the springing line at y = 0, from `z0` to `z1`.
//
//   h.region.at(0, 78, 0).children(Roof(h, { radius: 21, z0: -96, z1: 16, bay: 8 }))

export interface Props {
  /** To the shell's outer surface. */
  readonly radius: number;
  readonly z0: number;
  readonly z1: number;
  readonly bay: number;
  /** Where the first rib stands, along z: `z0` by default. */
  readonly offset?: number | undefined;
  /** Purlins at these angles in degrees (0 level toward +x, 90 the crown): every 22.5 by default. */
  readonly purlins?: ReadonlyArray<number> | undefined;
  readonly glass?: Material.Material | undefined;
  readonly rib?: Palette.Kit | undefined;
  /** How far ribs stand in from the glass, in blocks: 1 by default. */
  readonly depth?: number | undefined;
  readonly bulb?: Material.Material | undefined;
}

export const Roof = <Msg>(h: World.H<Msg>, props: Props) => {
  const { radius, z0, z1, bay } = props;
  const rib = props.rib ?? Palette.agedCopper;
  const depth = props.depth ?? 1;
  const ribs: ReadonlyArray<number> = Array.filter(Array.map(Array.range(0, Math.floor((z1 - z0) / bay)), (index) => (props.offset ?? z0) + index * bay), (z) => z <= z1);
  const purlins = props.purlins ?? [22.5, 45, 67.5, 90, 112.5, 135, 157.5];
  const inner = radius - 1.5;
  return h.region(
    h.vault.from(-Math.floor(radius), 0, z0).to(Math.floor(radius), 0, z1).along("z").rise(radius + 0.5).thickness(1).block(props.glass ?? Palette.glass),
    ...Array.map(ribs, (z) =>
      h.arc.center(0, 0, z).radius(radius).thickness(depth + 1).between(0, 180).along("z", 1).block(rib.block).smooth(rib.stairs, rib.slab)),
    ...Array.map(purlins, (angle) => {
      const radians = (angle * Math.PI) / 180;
      const x = Math.round(Math.cos(radians) * inner - 0.5), y = Math.round(Math.sin(radians) * inner);
      return h.box.from(x, y, z0).to(x, y, z1).block(rib.block);
    }),
    ...Array.flatMap(ribs, (z: number) => [
      h.block.at(-Math.floor(radius) + depth + 1, 1, z).block(props.bulb ?? Palette.bulb),
      h.block.at(Math.floor(radius) - depth - 1, 1, z).block(props.bulb ?? Palette.bulb),
    ]),
  );
};
