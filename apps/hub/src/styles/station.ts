import { Array, Option, String } from "effect";
import type * as Door from "../kit/Door.ts";
import * as Minecraft from "../scene/Minecraft.ts";
import * as Material from "../world/Material.ts";
import type * as World from "../world/World.ts";
import { Arch } from "./arch.ts";
import * as Palette from "./palette.ts";

// The iron-and-glass station: tuff brick walls with blind arches and a copper course, aged copper ribs over clear
// glass, pale stone floors with dark inlay, dark oak and bright copper close to the hand. What a hall drawn in it
// chooses; `Wall`, `Roof`, `Arch`, `Pillar`, `Window` and `Stair` draw the shapes. What moves is displays: the clock's
// hands here, the departure board's flaps in `board.ts`.

/** The choices of the style, for the detail components. */
export const wall = { body: Palette.tuff, trim: Palette.polishedTuff, recess: "minecraft:polished_deepslate", pilaster: Palette.agedCopper, course: Palette.agedCopper } as const;
export const roof = { rib: Palette.agedCopper, glass: Palette.glass, bulb: Palette.bulb } as const;
export const floor = {
  surface: Palette.paleFloor,
  inlay: Palette.darkInlay,
  /** The coping stone along a platform's edge, and the lip of it that overhangs the track. */
  edge: "minecraft:smooth_stone",
  lip: { id: "minecraft:smooth_stone_slab", properties: { type: "top" } },
  /** The tactile strip a step back from the edge: yellow, dotted. */
  tactile: "minecraft:sponge",
} as const;

/** A track's bed: ballast, sleepers across it, and its wall below the platforms. */
export const track = {
  ballast: Material.mix([["minecraft:gravel", 3], ["minecraft:tuff", 1]], { grain: 1 }),
  sleeper: { id: "minecraft:stripped_dark_oak_log", properties: { axis: "x" } },
  wall: "minecraft:polished_deepslate",
} as const;

/** The station's clock: black hands on its white face, the hour hand shorter and broader. */
export const hands = { block: "minecraft:black_concrete", hour: { length: 1.7, width: 0.22 }, minute: { length: 2.6, width: 0.14 } } as const;

/** The color of the wordmark: Minekube's ink, as on the website. */
export const wordmark = "#ededed";

/**
 * The clock's hands, block displays turning about `at` (the face's middle, on its front) as `time` ("HH:MM", more
 * after it ignored) says, gliding to each new minute. Facing south, toward a viewer looking north.
 */
export const clockHands = <Msg, P extends Minecraft.Platform>(h: Minecraft.H<Msg, P>, at: { readonly x: number; readonly y: number; readonly z: number }, time: string) => {
  const parts = Array.map(String.split(String.slice(time, 0, 5), ":"), (part) => Number.parseInt(part, 10) || 0);
  const hours = Option.getOrElse(Array.get(parts, 0), () => 0);
  const minutes = Option.getOrElse(Array.get(parts, 1), () => 0);
  const hand = (degrees: number, size: { readonly length: number; readonly width: number }, depth: number) => {
    // Clockwise as seen from the south: a negative turn about z. The hand's foot, not its corner, stays on the pivot.
    const radians = (-degrees * Math.PI) / 180;
    const pivot = { x: -(size.width / 2) * Math.cos(radians), y: -(size.width / 2) * Math.sin(radians), z: 0 };
    return h.blockDisplay.at(at.x, at.y, at.z + depth).facing(0).block(hands.block).brightness(15, 15).interpolate(20)
      .transform({
        translation: pivot,
        leftRotation: Minecraft.rotation({ degrees: -degrees, axis: { x: 0, y: 0, z: 1 } }),
        scale: { x: size.width, y: size.length, z: 0.05 },
      });
  };
  return [
    hand(((hours % 12) + minutes / 60) * 30, hands.hour, 0.02),
    hand(minutes * 6, hands.minute, 0.08),
  ];
};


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
