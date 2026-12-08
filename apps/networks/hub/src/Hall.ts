import { Array, Schema } from "effect";
import { Component, UiSchema, type View } from "effect/ui";
import * as Block from "./world/Block.ts";
import { Portal } from "./kit/Area.ts";
import * as Board from "./kit/Board.ts";
import * as Reveal from "./kit/Reveal.ts";
import { Door } from "./kit/Door.ts";
import type * as Scene from "./scene/minestom.ts";
import { departureBoard } from "./styles/board.ts";
import { Arch } from "./styles/arch.ts";
import * as Palette from "./styles/palette.ts";
import { Roof } from "./styles/roof.ts";
import * as Station from "./styles/station.ts";
import { Wall } from "./styles/wall.ts";
import * as Place from "./world/Place.ts";
import * as World from "./world/World.ts";

// The hub's hall (HALL.md), composed: one long iron-and-glass nave from the arrival to the end wall, three platforms
// and two tracks running into tunnels under the departure board, the logo panel and the clock in a fan window above.
// Behaviours from `kit/`, drawn in the station style of `styles/`, as a place (`world/Place.ts`): blocks for what
// stands, displays for what moves or reads, the board's flaps, the wordmark and the clock's hands. This file only says
// where things go. The departure board's state and the time come in as props: the hub keeps them.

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
  /** One more of the hall's parts shows (`Reveal`). */
  Revealed: {},
});
export type Message = typeof Message.Type;

/** The station doors, the trains boarded, and how many of the hall's parts show (`Reveal`). */
export const Model = Schema.Struct({ door: Schema.Boolean, departures: Schema.Int, shown: Schema.Int });

/** What the hub gives the hall: its departure board's flaps (`kit/Board.ts`), and the time ("HH:MM UTC"). */
export const Props = Schema.Struct({ board: Board.State, time: Schema.String });

/** How far from the arrival a player sees the whole hall, in chunks: the instance's view distance should reach it. */
export const viewDistance = Math.ceil((spawn.z - (north - 14)) / 16) + 1;

/**
 * The chunks the hall stands in, as `[x, z]`: a world that does not load chunks by itself loads these before it shows
 * the hall, since the end wall's displays can only be placed in a loaded chunk.
 */
export const chunks: ReadonlyArray<readonly [number, number]> = Array.flatMap(
  Array.range(Math.floor((-half - 8) / 16), Math.floor((half + 8) / 16)),
  (x) => Array.map(Array.range(Math.floor((north - 16) / 16), Math.floor((south + 8) / 16)), (z) => [x, z] as const),
);

/** The floor: pale stone, the platforms' edges and inlay, the tracks in their pits. */
const floor = (h: World.H<Message>) =>
  h.region(
    h.box.from(-half - 2, ground - 3, north - 1).to(half + 2, ground - 1, south + 1).block("minecraft:tuff"),
    h.box.from(-half, ground, north).to(half, ground, south).block(Station.floor.surface),
    ...Array.flatMap([-1, 1], (side) => [
      h.box.from(side * 2, ground, north).to(side * 2, ground, south).block(Station.floor.inlay),
      // Each platform edge: the tactile strip a step back, then the coping, its lip over the track.
      h.box.from(side * 4, ground, north).to(side * 4, ground, south).block(Station.floor.tactile),
      h.box.from(side * 5, ground, north).to(side * 5, ground, south).block(Station.floor.edge),
      h.box.from(side * 11, ground, north).to(side * 11, ground, south).block(Station.floor.edge),
      h.box.from(side * 12, ground, north).to(side * 12, ground, south).block(Station.floor.tactile),
    ]),
    ...Array.map(tracks, (x) => track(h, x, north - 14, south)),
  );

/**
 * A track at `x`: a pit two deep and two either side, its walls dark, the platforms' lips over it; a bed of ballast with
 * dark oak sleepers across it every other block, and the rail on them.
 */
const track = (h: World.H<Message>, x: number, from: number, to: number) =>
  h.region(
    h.box.from(x - 3, ground - 2, from).to(x + 3, ground - 1, to).block(Station.track.wall),
    h.box.from(x - 2, ground - 1, from).to(x + 2, ground, to).block("minecraft:air"),
    h.box.from(x - 2, ground - 2, from).to(x + 2, ground - 2, to).block(Station.track.ballast),
    ...Array.map(Array.filter(Array.range(from, to), (z) => (z & 1) === 0), (z) =>
      h.box.from(x - 1, ground - 2, z).to(x + 1, ground - 2, z).block(Station.track.sleeper)),
    h.box.from(x, ground - 1, from).to(x, ground - 1, to).block(Block.of("minecraft:rail", { shape: "north_south" })),
    // The platforms' lips, over the pit's edges; south of the hall's floor the track runs open.
    ...Array.map([x - 2, x + 2], (lip) => h.box.from(lip, ground, Math.max(from, north)).to(lip, ground, to).block(Station.floor.lip)),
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
      h.box.from(x - 3, ground - 2, north - 14).to(x + 3, ground + 8, north - 1).fill("walls").block("minecraft:blackstone")),
    ...Array.map(tracks, (x) => h.box.from(x - 3, ground + 9, north - 14).to(x + 3, ground + 9, north - 1).block("minecraft:blackstone")),
    // The departure board: black, framed in bright copper, proud of the wall.
    h.box.from(-14, ground + 6, north + 1).to(14, ground + 17, north + 1).fill("walls").block(Palette.brightCopper.block),
    h.box.from(-13, ground + 7, north + 1).to(13, ground + 16, north + 1).block("minecraft:black_concrete"),
    // The logo panel: a copper frame, polished deepslate, the orange hexagon; the wordmark goes right of it.
    h.box.from(-11, ground + 18, north + 1).to(11, ground + 26, north + 1).fill("walls").block(Palette.agedCopper.block),
    h.box.from(-10, ground + 19, north + 1).to(10, ground + 25, north + 1).block("minecraft:polished_deepslate"),
    logo(h, -6, ground + 22, north + 2),
    // The cornice, and the clock at the hub of the fan.
    h.box.from(-16, ground + 27, north + 1).to(16, ground + 27, north + 1).block({ id: "minecraft:oxidized_cut_copper_stairs", properties: { facing: "north", half: "top" } }),
    // The clock: a white face in a copper rim; its marks and hands are displays.
    h.cylinder.center(0, ground + 31, north + 1).radius(4.5).height(1).axis("z").block(Palette.brightCopper.block),
    h.cylinder.center(0, ground + 31, north + 2).radius(3.5).height(1).axis("z").block("minecraft:white_concrete"),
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

/**
 * Where the departure board, the wordmark and the clock face are: their middles a little in front of the end wall, far
 * enough that the wall does not show through them from the arrival, a hundred blocks away.
 */
const board = { x: 0.5, y: ground + 12, z: north + 2.3 } as const;
/** The flaps' size: their four rows a little under the black's ten blocks, over two blocks a row, read from the arrival. */
const boardScale = 9;
/**
 * How far the displays are drawn, in the client's 64 blocks: the length of the nave. Minestom sends entities only within
 * its entity view distance, 5 chunks unless `minestom.entity-view-distance` says more: the arrival is 6 chunks from the
 * end wall, so the hub's server says 8 (AGENTS.md).
 */
const reach = 2;
const wordmarkAt = { x: 4.5, y: ground + 22.5, z: north + 2.2 } as const;
const clockAt = { x: 0.5, y: ground + 31.5, z: north + 3.01 } as const;

/** The board's flaps on its black. */
const departures = (h: Place.H<Message, Scene.Platform>, state: Board.State) =>
  Board.Board({
    state,
    view: (parts) => departureBoard(h, parts, { at: { x: board.x, y: board.y - 4.65, z: board.z, yaw: 0 }, scale: boardScale, padded: false })
      // On the board's own black, without the display's: far off, a client draws the letters into their background.
      .background(0).viewRange(reach),
  });

/** The wordmark beside the logo. */
const wordmark = (h: Place.H<Message, Scene.Platform>) =>
  h.textDisplay.at(wordmarkAt.x, wordmarkAt.y - 1.05, wordmarkAt.z).facing(0).scale(8).background(0).brightness(15, 15).viewRange(reach)
    .children(h.span.color(Station.wordmark).bold().children("Minekube"));

/** The clock's dial: its marks and the cap over the hands. */
const dial = (h: Place.H<Message, Scene.Platform>) => h.region(...Array.map(Station.clockFace(h, clockAt), (part) => part.viewRange(reach)));

/** The clock's hands at `time`. */
const clock = (h: Place.H<Message, Scene.Platform>, time: string) =>
  h.region(...Array.map(Station.clockHands(h, clockAt, time), (hand) => hand.viewRange(reach)));

/** The kiosk on the west platform. */
const kiosk = (h: World.H<Message>) => Station.kiosk(h, { x: -16, y: ground + 1, z: 4 });

/** The roof: the vault's ribs and glass over the nave. */
const roof = (h: World.H<Message>) => h.region.at(0, spring, 0).children(Roof(h, { radius: half, z0: north, z1: south, bay, ...Station.roof }));

/** The tunnels under the end wall: walking into one boards its train. */
const portals = (h: World.H<Message>) =>
  h.region(
    ...Array.map(tracks, (x, platform) =>
      Portal({
        onEnter: ({ player }): Message => Message.Departed({ player, platform }),
        view: (portal) => portal.zone(h.zone.from(x - 2, ground - 1, north - 12).to(x + 2, ground + 5, north - 10)),
      })),
  );

type Part = (h: Place.H<Message, Scene.Platform>, model: typeof Model.Type, props: typeof Props.Type) => View.Node<Message, never>;

/** The hall's parts, in the order they first show; one not shown yet is not built either. */
const parts: ReadonlyArray<Part> = [
  (h) => h.lazy(floor),
  (h) => h.lazy(side, -1),
  (h) => h.lazy(side, 1),
  (h) => h.lazy(roof),
  (h) => h.lazy(endWall),
  (h, model) => h.lazy(entrance, model.door),
  (h) => h.lazy(kiosk),
  (h) => h.lazy(portals),
  (h, _, props) => h.lazy(departures, props.board),
  (h) => h.lazy(wordmark),
  (h) => h.lazy(dial),
  (h, _, props) => h.lazy(clock, props.time),
];


/**
 * The hall. Each part is built again only when what it shows changes (`h.lazy`): a turn of the board's flaps rebuilds
 * the board's text, a new minute the clock's two hands, and nothing else. Work done once a minute runs in GraalJS's
 * interpreter, never warm enough to compile, so it must be little. At first the parts show one a task (`Reveal`):
 * built at once, the hall would hold a cold server's thread for seconds, and players joining then would wait for it.
 */
export const Hall = Component.withElements(Place.vocabulary<Scene.Platform>())({ name: "Hall", props: Props, model: Model, message: Message }).make({
  init: () => ({ door: false, departures: 0, shown: 0 }),
  update: {
    DoorToggled: ($, { open }) => $.evolve({ door: open }),
    Departed: ($) => $.evolve({ departures: $.model.departures + 1 }),
    Revealed: ($) => $.evolve({ shown: Reveal.next($.model.shown, parts.length) }),
  },
  subscriptions: ($) => [Reveal.revealing($.model.shown, parts.length, Message.Revealed())],
  view: (h, model) => h.region(...Array.map(Array.take(parts, model.shown), (part) => part(h, model, h.props))),
});
