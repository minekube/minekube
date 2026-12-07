import { Schemas } from "@minekube/minestom-types/schemas";
import { Array, Option, Schema } from "effect";
import * as Departures from "./departures.ts";
import * as Board from "./kit/Board.ts";
import { Command, Component, UiSchema } from "effect/ui";

// The hub's rules, with no server in sight: this module imports no Java, so Stories and replays run in Bun.
// Players are what Minestom identifies them by, `Player.getUuid()`, in its generated data form.
export const PlayerId = Schemas["java.util.UUID"];
export type PlayerId = typeof PlayerId.Type;

export const HubMessage = UiSchema.TaggedEnum({
  /**
   * The players in the hub when this revision started, in the order they arrived: none on a fresh server, everyone
   * still connected after a deploy swapped the revision in. They are not welcomed again.
   */
  Present: { players: Schema.Array(Schema.Struct({ player: PlayerId, name: Schema.String })) },
  /** A player arrived in the hub. */
  Joined: { player: PlayerId, name: Schema.String },
  /** A player left the hub. */
  Left: { player: PlayerId },
  /** A player asked for a login code: `/login`, the key in the hotbar, the key at the arrival, or `/help`. */
  LoginRequested: { player: PlayerId },
  /** A player asked for a new code in place of the one they have: it was used, or they want another. */
  NewCodeRequested: { player: PlayerId },
  /** The Minekube API gave the player a login code, good until `expiresAt` (Unix ms). */
  LoginIssued: { player: PlayerId, code: Schema.String, expiresAt: Schema.Finite },
  /** The Minekube API gave no code. */
  LoginFailed: { player: PlayerId, reason: Schema.String },
  /** A player asked what the hub is and what they can do in it: `/help`. */
  HelpRequested: { player: PlayerId },
  /** A player closed the dialog they had open. */
  DialogClosed: { player: PlayerId },
  /** The clock: Unix ms. */
  Ticked: { now: Schema.Finite },
  /** The board's flaps turn one step. */
  Flapped: {},
});

/** Makes the world a calm place to arrive in, its time and weather fixed, and answers who is in it: `Present`. */
export class Prepare extends Command.Service<Prepare>()("hub/Prepare", { success: HubMessage }) {}

/** Tells a player where they are; `returning` when the hub welcomed them before. */
export class Welcome extends Command.Service<Welcome>()("hub/Welcome", {
  args: { player: PlayerId, name: Schema.String, returning: Schema.Boolean },
}) {}

/**
 * Asks the Minekube API for a one-time login code for the player, as Minekube's login server: Mojang authenticated
 * them when they joined, in online mode. Answers `LoginIssued` or `LoginFailed`.
 */
export class IssueLoginCode extends Command.Service<IssueLoginCode>()("hub/IssueLoginCode", {
  args: { player: PlayerId },
  success: HubMessage,
}) {}

/** Tells the player something went wrong. */
export class Tell extends Command.Service<Tell>()("hub/Tell", {
  args: { player: PlayerId, text: Schema.String },
}) {}

/** The dialogs a player can have open: what the hub is (`/help`), and their login code. */
export const Dialog = Schema.Literals(["help", "login"]);
export type Dialog = typeof Dialog.Type;

/** A login code a player holds. */
export const Issued = Schema.Struct({ player: PlayerId, code: Schema.String, expiresAt: Schema.Finite });
export type Issued = typeof Issued.Type;

/** The board turning to its rows with `change`, from what it shows now. */
const retarget = (
  model: { readonly board: Board.State; readonly time: string; readonly arrived: string },
  change: { readonly time?: string; readonly arrived?: string },
): Board.State => {
  const time = change.time ?? model.time;
  const arrived = change.arrived ?? model.arrived;
  return Board.retarget(model.board, Departures.rows({ time, arrived: arrived === "" ? undefined : arrived }));
};

/** A held code is shown again while it has this long left (ms); with less, the player gets a new one. */
const keepFor = 30_000;

type Opened = { readonly player: PlayerId; readonly dialog: Dialog; readonly times: number };

/**
 * `open` with `dialog` open for `player`, in place of what they had open. Each opening counts, so the view shows the
 * dialog again even when the player closed the last one themselves (Escape), which the hub never hears of.
 */
const opening = (open: ReadonlyArray<Opened>, player: PlayerId, dialog: Dialog): ReadonlyArray<Opened> => {
  const times = Option.match(Array.findFirst(open, (entry) => entry.player === player), { onNone: () => 0, onSome: (entry) => entry.times });
  return [...Array.filter(open, (entry) => entry.player !== player), { player, dialog, times: times + 1 }];
};

const closing = (open: ReadonlyArray<Opened>, player: PlayerId) => Array.filter(open, (entry) => entry.player !== player);

/** Whether `player` has `dialog` open. */
export const isOpen = (open: ReadonlyArray<Opened>, player: PlayerId, dialog: Dialog) =>
  Array.some(open, (entry) => entry.player === player && entry.dialog === dialog);

export const Hub = Component.define({
  name: "Hub",
  model: Schema.Struct({
    /** Players welcomed since this version of the hub started, each once: who comes again is welcomed back. */
    seen: Schema.Array(PlayerId),
    /** The players in the hub now, in the order they arrived. */
    online: Schema.Array(Schema.Struct({ player: PlayerId, name: Schema.String })),
    /** Players waiting for a login code; asking again meanwhile asks the API once. */
    loggingIn: Schema.Array(PlayerId),
    /**
     * The codes players have, until they expire: asking again shows the same code rather than asking the API for
     * another. A code works once; the dialog's "New code" asks for another.
     */
    codes: Schema.Array(Issued),
    /** Which dialog each player has open, and how often one was opened for them. */
    open: Schema.Array(Schema.Struct({ player: PlayerId, dialog: Dialog, times: Schema.Int })),
    /** The clock's last tick, Unix ms: 0 before the first. */
    now: Schema.Finite,
    /** The departure board's flaps (`kit/Board.ts`), turning to what `departures.ts` says. */
    board: Board.State,
    /** The time the board shows, and who arrived last, empty before anyone did. */
    time: Schema.String,
    arrived: Schema.String,
  }),
  message: HubMessage,
}).logic({
  init: ($) =>
    $.set({
      seen: [],
      online: [],
      loggingIn: [],
      codes: [],
      open: [],
      now: 0,
      board: Board.start(Departures.rows({ time: "", arrived: undefined })),
      time: "",
      arrived: "",
    }).run(Prepare.make()),
  update: {
    Present: ($, { players }) => {
      const arrived = Option.getOrElse(Option.map(Array.last(players), (entry) => entry.name), () => "");
      return $.evolve({
        online: players,
        seen: Array.dedupe([...$.model.seen, ...Array.map(players, (entry) => entry.player)]),
        arrived,
        board: retarget($.model, { arrived }),
      });
    },
    Joined: ($, { player, name }) => {
      const arrived = $.evolve({
        arrived: name,
        board: retarget($.model, { arrived: name }),
        online: [...Array.filter($.model.online, (entry) => entry.player !== player), { player, name }],
      });
      return $.model.seen.includes(player)
        ? arrived.run(Welcome.make({ player, name, returning: true }))
        : arrived.evolve({ seen: [...$.model.seen, player] }).run(Welcome.make({ player, name, returning: false }));
    },
    Left: ($, { player }) =>
      $.evolve({ online: Array.filter($.model.online, (entry) => entry.player !== player), open: closing($.model.open, player) }),
    LoginRequested: ($, { player }) => {
      if ($.model.loggingIn.includes(player)) return $;
      const held = Array.findFirst($.model.codes, (issued) => issued.player === player && issued.expiresAt - $.model.now > keepFor);
      return Option.isSome(held)
        ? $.evolve({ open: opening($.model.open, player, "login") })
        : $.evolve({ loggingIn: [...$.model.loggingIn, player] }).run(IssueLoginCode.make({ player }));
    },
    NewCodeRequested: ($, { player }) =>
      $.model.loggingIn.includes(player)
        ? $
        : $.evolve({ codes: Array.filter($.model.codes, (issued) => issued.player !== player), loggingIn: [...$.model.loggingIn, player] })
          .run(IssueLoginCode.make({ player })),
    LoginIssued: ($, { player, code, expiresAt }) =>
      $.evolve({
        loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player),
        codes: [...Array.filter($.model.codes, (issued) => issued.player !== player), { player, code, expiresAt }],
        // A dialog showing the old code shows the new one in place.
        open: isOpen($.model.open, player, "login") ? $.model.open : opening($.model.open, player, "login"),
      }),
    LoginFailed: ($, { player, reason }) =>
      $.evolve({
        loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player),
        open: isOpen($.model.open, player, "login") ? closing($.model.open, player) : $.model.open,
      }).run(Tell.make({ player, text: `No login code right now: ${reason}` })),
    HelpRequested: ($, { player }) => $.evolve({ open: opening($.model.open, player, "help") }),
    DialogClosed: ($, { player }) => $.evolve({ open: closing($.model.open, player) }),
    Ticked: ($, { now }) => {
      const time = Departures.clock(now);
      const codes = Array.filter($.model.codes, (issued) => issued.expiresAt > now);
      const ticked = $.evolve({ now, codes: codes.length === $.model.codes.length ? $.model.codes : codes });
      return time === $.model.time ? ticked : ticked.evolve({ time, board: retarget($.model, { time }) });
    },
    Flapped: ($) => (Board.turning($.model.board) ? $.evolve({ board: Board.step($.model.board) }) : $),
  },
});
