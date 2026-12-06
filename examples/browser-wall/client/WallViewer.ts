import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Pixel } from "../src/BrowserWall.ts";

// Players for the wall's end-to-end test, as rules with no client in sight. A viewer finds the wall and reports
// every change of the maps its client received; an action, a bundle installed while the viewer runs, aims at a
// wall pixel and clicks or scrolls once, as a player does with the mouse; a typist fills in the address dialog and
// opens it; a screenshot saves what the player sees. Each records what it did, which is what the test waits for.
// `viewer.ts`, `act.ts`, `open.ts` and `screenshot.ts` play them.
const Tiles = Schema.Array(Schema.String);

export const ViewerMessage = UiSchema.TaggedEnum({
  FoundWall: {},
  /** The maps' pixels changed: one hash per map, row by row from the top left. */
  SawTiles: { tiles: Tiles },
});

/** Waits until the player is in a world and sees the whole wall. */
export class FindWall extends Command.Service<FindWall>()("wall-viewer/FindWall", { success: ViewerMessage }) {}

/** Waits until the wall's maps differ from `tiles`, and reports them. */
export class Watch extends Command.Service<Watch>()("wall-viewer/Watch", { args: { tiles: Tiles }, success: ViewerMessage }) {}

export const WallViewer = Component.define({
  name: "WallViewer",
  model: Schema.Struct({ tiles: Tiles, changes: Schema.Int }),
  message: ViewerMessage,
}).logic({
  init: ($) => $.set({ tiles: [], changes: 0 }).run(FindWall.make()),
  update: {
    FoundWall: ($) => $.run(Watch.make({ tiles: $.model.tiles })),
    SawTiles: ($, { tiles }) => $.set({ tiles, changes: $.model.changes + 1 }).run(Watch.make({ tiles })),
  },
});

export const Action = Schema.Literals(["click", "scroll"]);

export const ActionMessage = UiSchema.TaggedEnum({
  /** The player aimed at `at` and clicked, or moved the hotbar one slot on, as the mouse wheel does. */
  Acted: { action: Action, at: Pixel },
});

/** Aims at `at` on the wall and does `action` once. */
export class Act extends Command.Service<Act>()("wall-action/Act", { args: { action: Action, at: Pixel }, success: ActionMessage }) {}

export const WallAction = Component.define({
  name: "WallAction",
  props: Schema.Struct({ action: Action, at: Pixel }),
  model: Schema.Struct({ done: Schema.Boolean }),
  message: ActionMessage,
}).logic({
  init: ($) => $.set({ done: false }).run(Act.make($.props)),
  update: {
    Acted: ($) => $.set({ done: true }),
  },
});

export const TypistMessage = UiSchema.TaggedEnum({
  /** The address dialog showed, and the player typed `address` into it and pressed Open. */
  Opened: { address: Schema.String },
});

/** Waits for the address dialog, types `address` and presses Open. */
export class TypeAddress extends Command.Service<TypeAddress>()("wall-typist/TypeAddress", {
  args: { address: Schema.String },
  success: TypistMessage,
}) {}

export const Typist = Component.define({
  name: "Typist",
  props: Schema.Struct({ address: Schema.String }),
  model: Schema.Struct({ done: Schema.Boolean }),
  message: TypistMessage,
}).logic({
  init: ($) => $.set({ done: false }).run(TypeAddress.make($.props)),
  update: {
    Opened: ($) => $.set({ done: true }),
  },
});

export const ScreenshotMessage = UiSchema.TaggedEnum({
  /** What the player saw is saved. */
  Saved: {},
});

/** Saves what the player sees once the client drew a frame. */
export class Grab extends Command.Service<Grab>()("wall-screenshot/Grab", { success: ScreenshotMessage }) {}

export const Screenshot = Component.define({
  name: "Screenshot",
  model: Schema.Struct({ saved: Schema.Boolean }),
  message: ScreenshotMessage,
}).logic({
  init: ($) => $.set({ saved: false }).run(Grab.make()),
  update: {
    Saved: ($) => $.set({ saved: true }),
  },
});
