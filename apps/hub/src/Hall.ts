import { Array, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import * as Block from "./world/Block.ts";
import { Portal } from "./kit/Area.ts";
import { Door } from "./kit/Door.ts";
import { Arch } from "./styles/arch.ts";
import * as Palette from "./styles/palette.ts";
import { Roof } from "./styles/roof.ts";
import * as Station from "./styles/station.ts";
import { Wall } from "./styles/wall.ts";
import * as World from "./world/World.ts";

// The hub's hall (HALL.md), composed: one long iron-and-glass nave from the arrival to the end wall, three platforms
// and two tracks running into tunnels under the departure board, the logo panel and the clock in a fan window above.
// Behaviours from `kit/`, drawn in the station style of `styles/`, on the world vocabulary of `world/`; this file only
// says where things go.

/** The floor players stand on: its blocks are at this y. */
export const ground = 64;
/** Where players arrive, facing north down the nave. */
export const spawn = { x: 0.5, y: ground + 1, z: 9.5, yaw: 180, pitch: 0 } as const;

const half = 21;
const south = 16;
const north = -96;
const spring = ground + 14;
const bay = 8;
const tracks = [-8, 8] as const;

export const Message = UiSchema.TaggedEnum({
  DoorToggled: { open: Schema.Boolean },
  Departed: { player: World.PlayerId, platform: Schema.Int },
});
export type Message = typeof Message.Type;

export const Model = Schema.Struct({ door: Schema.Boolean, departures: Schema.Int });

/** The floor: pale stone, the platforms' edges and inlay, the tracks in their pits. */
const floor = (h: World.H<Message>) =>
  h.region(
    h.box.from(-half - 2, ground - 3, north - 1).to(half + 2, ground - 1, south + 1).block("minecraft:tuff"),
    h.box.from(-half, ground, north).to(half, ground, south).block(Station.floor.surface),
    ...Array.flatMap([-1, 1], (side) => [
      h.box.from(side * 2, ground, north).to(side * 2, ground, south).block(Station.floor.inlay),
      h.box.from(side * 4, ground, north).to(side * 4, ground, south).block(Station.floor.line),
      h.box.from(side * 5, ground, north).to(side * 5, ground, south).block(Station.floor.edge),
      h.box.from(side * 11, ground, north).to(side * 11, ground, south).block(Station.floor.edge),
      h.box.from(side * 12, ground, north).to(side * 12, ground, south).block(Station.floor.line),
    ]),
    ...Array.map(tracks, (x) => track(h, x, north - 14, south)),
  );

/** A track at `x`: a pit two blocks either side, gravel, dark oak sleepers every other block, the rail. */
const track = (h: World.H<Message>, x: number, from: number, to: number) =>
  h.region(
    h.box.from(x - 2, ground, from).to(x + 2, ground, to).block("minecraft:air"),
    h.box.from(x - 2, ground - 1, from).to(x + 2, ground - 1, to).block("minecraft:gravel"),
    ...Array.map(Array.filter(Array.range(from, to), (z) => (z & 1) === 0), (z) =>
      h.box.from(x - 1, ground - 1, z).to(x + 1, ground - 1, z).block("minecraft:dark_oak_planks")),
    h.box.from(x, ground, from).to(x, ground, to).block(Block.of("minecraft:rail", { shape: "north_south" })),
  );

/** A side wall: tuff with blind arches to ground + 5, then glass between copper grates and pilasters to the springing. */
const side = (h: World.H<Message>, sign: -1 | 1) => {
  const x = sign * half;
  return h.region(
    sign < 0
      ? h.region.at(x, ground, south).turn(3).children(Wall(h, { length: south - north + 1, height: 6, bay, ...Station.wall }))
      : h.region.at(x, ground, north).turn(1).children(Wall(h, { length: south - north + 1, height: 6, bay, ...Station.wall })),
    h.box.from(x, ground + 6, north).to(x, spring - 1, south).block(Palette.glass),
    h.box.from(x + sign, ground + 6, north).to(x + sign, spring - 1, south).block("minecraft:air"),
    ...Array.map(Array.filter(Array.range(north, south), (z) => (z - north) % 4 === 2), (z) =>
      h.box.from(x, ground + 6, z).to(x, spring - 2, z).block(Palette.grate)),
    // The eave: a ledge of grates, shroomlights behind it.
    h.box.from(x, spring - 1, north).to(x, spring - 1, south).block(Palette.grate),
    h.box.from(x + sign, spring - 1, north).to(x + sign, spring - 1, south).block("minecraft:shroomlight"),
    // Each rib comes down the wall as a copper pilaster.
    ...Array.map(Array.filter(Array.range(north, south), (z) => (z - north) % bay === 0), (z) =>
      h.box.from(x - sign, ground + 6, z).to(x - sign, spring - 1, z).block(Palette.agedCopper.block)),
  );
};

/** The end wall in the north: tunnels for the tracks, the board, the logo panel, the clock in a fan window. */
const endWall = (h: World.H<Message>) =>
  h.region(
    // The lunette under the vault: glass, then calcite below the cornice and copper spokes above it.
    h.arc.center(0, spring, north).radius(half + 0.5).thickness(half + 0.5).between(0, 180).along("z", 1).block(Palette.glass),
    h.box.from(-half, ground + 6, north).to(half, spring, north).block(Palette.calcite.block),
    h.replace.over("minecraft:glass").children(
      h.box.from(-half, spring, north).to(half, ground + 28, north).block(Palette.calcite.block),
      ...Array.map(Array.range(0, 12), (step) => {
        const radians = (step * 15 * Math.PI) / 180;
        return h.line.from(Math.round(Math.cos(radians) * 4), ground + 31 + Math.round(Math.sin(radians) * 4), north)
          .to(Math.round(Math.cos(radians) * 24), ground + 31 + Math.round(Math.sin(radians) * 24), north).block(Palette.agedCopper.block);
      }),
    ),
    h.box.from(-half - 1, ground + 6, north - 1).to(half + 1, ground + 27, north - 1).block(Palette.tuff.block),
    // Copper pilasters on the calcite.
    ...Array.flatMap([-18, -13, 13, 18], (x) => [
      h.replace.over("minecraft:calcite").children(h.box.from(x, ground + 6, north).to(x, ground + 27, north).block(Palette.agedCopper.block)),
    ]),
    h.region.at(-half, ground, north).children(
      Wall(h, { length: 2 * half + 1, height: 6, ...Station.wall, bay: undefined }),
      ...Array.map(tracks, (x) => Arch(h, { x: x + half, y: 0, width: 5, height: 5, depth: 3 })),
    ),
    ...Array.map(tracks, (x) =>
      h.box.from(x - 3, ground - 1, north - 14).to(x + 3, ground + 8, north - 1).fill("walls").block("minecraft:blackstone")),
    ...Array.map(tracks, (x) => h.box.from(x - 3, ground + 9, north - 14).to(x + 3, ground + 9, north - 1).block("minecraft:blackstone")),
    // The departure board: black, framed in bright copper, proud of the wall.
    h.box.from(-12, ground + 8, north + 1).to(12, ground + 16, north + 1).fill("walls").block(Palette.brightCopper.block),
    h.box.from(-11, ground + 9, north + 1).to(11, ground + 15, north + 1).block("minecraft:black_concrete"),
    // The logo panel: a copper frame, polished deepslate, the orange hexagon; the wordmark goes right of it.
    h.box.from(-11, ground + 17, north + 1).to(11, ground + 25, north + 1).fill("walls").block(Palette.agedCopper.block),
    h.box.from(-10, ground + 18, north + 1).to(10, ground + 24, north + 1).block("minecraft:polished_deepslate"),
    logo(h, -6, ground + 21, north + 2),
    // The cornice, and the clock at the hub of the fan.
    h.box.from(-16, ground + 27, north + 1).to(16, ground + 27, north + 1).block({ id: "minecraft:oxidized_cut_copper_stairs", properties: { facing: "north", half: "top" } }),
    h.cylinder.center(0, ground + 31, north + 1).radius(4).height(1).axis("z").block(Palette.brightCopper.block),
    h.cylinder.center(0, ground + 31, north + 2).radius(3).height(1).axis("z").block("minecraft:white_concrete"),
    ...Array.map([[0, 2], [2, 0], [0, -2], [-2, 0]] as const, ([dx, dy]) => h.block.at(dx, ground + 31 + dy, north + 3).block("minecraft:polished_blackstone_button")),
  );

/** The Minekube logo in blocks: an orange hexagon, pointy side up, its inner corner lighter, seven blocks tall. */
const logo = (h: World.H<Message>, x: number, y: number, z: number) => {
  const rows = ["  OOO  ", " OMMMO ", "OMMMMMO", "OMMLMMO", "OMLLLMO", " OLLLO ", "  OOO  "];
  const blocks = { O: "minecraft:orange_concrete", M: "minecraft:orange_concrete_powder", L: "minecraft:honeycomb_block" } as const;
  return h.region(
    ...Array.flatMap(rows, (row, index) =>
      Array.flatMap(Array.range(0, row.length - 1), (column) => {
        const key = row[column];
        return key === "O" || key === "M" || key === "L" ? [h.block.at(x - 3 + column, y + 3 - index, z).block(blocks[key])] : [];
      })),
  );
};

/** The south end: a low wall with the station doors, a fan of glass and copper above. */
const entrance = (h: World.H<Message>, open: boolean) =>
  h.region(
    h.arc.center(0, spring, south).radius(half + 0.5).thickness(half + 0.5).between(0, 180).along("z", 1).block(Palette.glass),
    h.box.from(-half, ground + 6, south).to(half, spring, south).block(Palette.glass),
    h.replace.over("minecraft:glass").children(
      ...Array.map(Array.range(0, 12), (step) => {
        const radians = (step * 15 * Math.PI) / 180;
        return h.line.from(0, ground + 6, south).to(Math.round(Math.cos(radians) * 30), ground + 6 + Math.round(Math.sin(radians) * 30), south).block(Palette.agedCopper.block);
      }),
      h.box.from(-half, spring, south).to(half, spring, south).block(Palette.agedCopper.block),
    ),
    h.region.at(half, ground, south).turn(2).children(
      Wall(h, { length: 2 * half + 1, height: 6, ...Station.wall, bay: undefined }),
      Door({
        open,
        onToggle: (next): Message => Message.DoorToggled({ open: next }),
        view: (door) => Station.door(h, door, { x: half, y: 1, width: 7, height: 5, depth: 2 }),
      }),
    ),
  );

/** The hall. */
export const Hall = Component.withElements(World.vocabulary)({ name: "Hall", model: Model, message: Message }).make({
  init: () => ({ door: false, departures: 0 }),
  update: {
    DoorToggled: ($, { open }) => $.evolve({ door: open }),
    Departed: ($) => $.evolve({ departures: $.model.departures + 1 }),
  },
  view: (h, model) =>
    h.region(
      h.lazy(floor),
      h.lazy(side, -1),
      h.lazy(side, 1),
      h.region.at(0, spring, 0).children(Roof(h, { radius: half, z0: north, z1: south, bay, ...Station.roof })),
      h.lazy(endWall),
      entrance(h, model.door),
      h.region(
        Station.kiosk(h, { x: -16, y: ground + 1, z: 4 }),
      ),
      ...Array.map(tracks, (x, platform) =>
        Portal({
          onEnter: ({ player }): Message => Message.Departed({ player, platform }),
          view: (portal) => portal.zone(h.zone.from(x - 2, ground, north - 12).to(x + 2, ground + 5, north - 10)),
        })),
    ),
});
