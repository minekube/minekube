import { Schemas } from "@minekube/minestom-types/schemas";
import { Array, Option, Schema } from "effect";
import * as Departures from "./departures.ts";
import * as Board from "./kit/Board.ts";
import { Command, Component, UiSchema } from "effect/ui";

// The hub's rules, with no server in sight: this module imports no Java, so Stories and replays run in Bun.
// Players are what Minestom identifies them by, `Player.getUuid()`, in its generated data form.
export const PlayerId = Schemas["java.util.UUID"];
export type PlayerId = typeof PlayerId.Type;

/**
 * One of a player's networks, as the Minekube API tells the hub: whether a version of it is deployed, and where its
 * players join (`<network>.<domain>`, on the port the player reached the hub by), none where the hub does not know.
 */
export const Network = Schema.Struct({
  name: Schema.String,
  deployed: Schema.Boolean,
  address: Schema.optionalKey(Schema.Struct({ host: Schema.String, port: Schema.Int })),
});
export type Network = typeof Network.Type;

/**
 * What the hub knows of where a player can play: looking it up, what the API said (`at`, Unix ms; `truncated` when
 * they own more networks than it said), or why it could not say.
 */
export const Places = Schema.Union([
  Schema.TaggedStruct("Looking", {}),
  Schema.TaggedStruct("Known", { linked: Schema.Boolean, networks: Schema.Array(Network), truncated: Schema.Boolean, at: Schema.Finite }),
  Schema.TaggedStruct("Unknown", { reason: Schema.String }),
]);
export type Places = typeof Places.Type;

export const HubMessage = UiSchema.TaggedEnum({
  /**
   * The players in the hub when this revision started, in the order they arrived: none on a fresh server, everyone
   * still connected after a deploy swapped the revision in. They are not welcomed again. What an earlier revision
   * left on each comes along: whether it greeted them with their networks, and the login code it gave them.
   */
  Present: {
    players: Schema.Array(Schema.Struct({
      player: PlayerId,
      name: Schema.String,
      greeted: Schema.optionalKey(Schema.Boolean),
      code: Schema.optionalKey(Schema.Struct({ code: Schema.String, expiresAt: Schema.Finite })),
    })),
  },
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
  /** A player asked where they can play: `/networks`, or the item in the hotbar. */
  NetworksRequested: { player: PlayerId },
  /** The Minekube API said whether the player linked their account to mk, and which networks they own. */
  NetworksFound: { player: PlayerId, linked: Schema.Boolean, networks: Schema.Array(Network), truncated: Schema.Boolean },
  /** The Minekube API could not say. */
  NetworksUnknown: { player: PlayerId, reason: Schema.String },
  /** A player asked to join one of their networks: a button, a click in the chat, or `/join <network>`. */
  JoinRequested: { player: PlayerId, network: Schema.String },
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

/**
 * Asks the Minekube API, as the hub's login server, whether the player linked their account and which networks they
 * own, with the address of each. Answers `NetworksFound` or `NetworksUnknown`. The Hub asks for a player at most
 * once at a time (`looking`).
 */
export class LookUpNetworks extends Command.Service<LookUpNetworks>()("hub/LookUpNetworks", {
  args: { player: PlayerId },
  success: HubMessage,
}) {}

/**
 * Asks the Minekube API for the domain its networks are under (`<network>.<domain>`), which `LookUpNetworks`
 * addresses networks with, until it says. The Hub asks as it starts: then the API client's first request, slow while
 * its code runs cold (seconds on a small CPU), is made before anyone joins, not inside the first player's join, which
 * the server waits for.
 */
export class LookUpDomain extends Command.Service<LookUpDomain>()("hub/LookUpDomain", {}) {}

/**
 * Greets a player whose account is linked: a line in the chat with their networks, each a click away (`truncated`
 * when they own more), and the item in the hotbar that shows them. `login` when they just logged in with `mk login`.
 * The player keeps that they were greeted across a revision swap (`Present`).
 */
export class Greet extends Command.Service<Greet>()("hub/Greet", {
  args: { player: PlayerId, name: Schema.String, networks: Schema.Array(Network), truncated: Schema.Boolean, login: Schema.Boolean },
}) {}

/**
 * Sends the player to `address`, where `network`'s players join: Minecraft's transfer, with the address in the
 * chat for when the client does not go.
 */
export class Transfer extends Command.Service<Transfer>()("hub/Transfer", {
  args: { player: PlayerId, network: Schema.String, address: Schema.Struct({ host: Schema.String, port: Schema.Int }) },
}) {}

/** The dialogs a player can have open: what the hub is (`/help`), their login code, and their networks. */
export const Dialog = Schema.Literals(["help", "login", "networks"]);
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

/**
 * While a player holds a code and has not linked their account, the hub asks the API whether they did this long
 * after the code came (ms), then every `pollEvery`: `mk login` takes a few seconds to type.
 */
const firstPoll = 2_000;
const pollEvery = 5_000;

/** What the API said of a player's networks is shown again without asking while it is younger than this (ms). */
const fresh = 5_000;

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

/** What the hub knows of where `player` can play, if it asked. */
const placesOf = (where: ReadonlyArray<{ readonly player: PlayerId; readonly places: Places }>, player: PlayerId) =>
  Option.map(Array.findFirst(where, (entry) => entry.player === player), (entry) => entry.places);

/** `where` with `places` for `player`. */
const placing = (where: ReadonlyArray<{ readonly player: PlayerId; readonly places: Places }>, player: PlayerId, places: Places) => [
  ...Array.filter(where, (entry) => entry.player !== player),
  { player, places },
];

/** `looking` and the lookups to run for `players`, each asked for once at a time. */
const lookingUp = (looking: ReadonlyArray<PlayerId>, players: ReadonlyArray<PlayerId>) => {
  const asked = Array.filter(Array.dedupe(players), (player) => !looking.includes(player));
  return { looking: asked.length === 0 ? looking : [...looking, ...asked], commands: Array.map(asked, (player) => LookUpNetworks.make({ player })) };
};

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
    /** Where each player online can play, once the hub asked the API: their networks. */
    where: Schema.Array(Schema.Struct({ player: PlayerId, places: Places })),
    /** Players with a code who have not linked their account yet, and when the hub next asks whether they did (ms). */
    linking: Schema.Array(Schema.Struct({ player: PlayerId, at: Schema.Finite })),
    /** Players greeted with their networks since they joined. */
    greeted: Schema.Array(PlayerId),
    /** Players whose networks the hub is asking the API for now: once at a time each. */
    looking: Schema.Array(PlayerId),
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
      where: [],
      linking: [],
      greeted: [],
      looking: [],
      now: 0,
      board: Board.start(Departures.rows({ time: "", arrived: undefined })),
      time: "",
      arrived: "",
    }).run(Prepare.make(), LookUpDomain.make()),
  update: {
    Present: ($, { players }) => {
      const arrived = Option.getOrElse(Option.map(Array.last(players), (entry) => entry.name), () => "");
      const greeted = Array.map(Array.filter(players, (entry) => entry.greeted === true), (entry) => entry.player);
      // Who held a code still does, and the hub asks again whether they used it. Everyone's networks are asked for
      // again, so a click on one in the chat joins it; who was not greeted yet hears where they can play once, if
      // they logged in meanwhile.
      const codes = Array.flatMap(players, (entry) => (entry.code === undefined ? [] : [{ player: entry.player, ...entry.code }]));
      const { looking, commands } = lookingUp($.model.looking, Array.map(players, (entry) => entry.player));
      return $.evolve({
        online: Array.map(players, ({ player, name }) => ({ player, name })),
        seen: Array.dedupe([...$.model.seen, ...Array.map(players, (entry) => entry.player)]),
        arrived,
        board: retarget($.model, { arrived }),
        greeted: Array.dedupe([...$.model.greeted, ...greeted]),
        codes: [...Array.filter($.model.codes, (issued) => !Array.some(codes, (restored) => restored.player === issued.player)), ...codes],
        linking: [
          ...$.model.linking,
          ...Array.map(Array.filter(codes, (issued) => !greeted.includes(issued.player)), (issued) => ({ player: issued.player, at: $.model.now + firstPoll })),
        ],
        looking,
      }).run(...commands);
    },
    Joined: ($, { player, name }) => {
      const arrived = $.evolve({
        arrived: name,
        board: retarget($.model, { arrived: name }),
        online: [...Array.filter($.model.online, (entry) => entry.player !== player), { player, name }],
      });
      // Whether they linked their account before: then they hear where they can play.
      const { looking, commands } = lookingUp($.model.looking, [player]);
      return $.model.seen.includes(player)
        ? arrived.evolve({ looking }).run(Welcome.make({ player, name, returning: true }), ...commands)
        : arrived.evolve({ seen: [...$.model.seen, player], looking }).run(Welcome.make({ player, name, returning: false }), ...commands);
    },
    Left: ($, { player }) =>
      $.evolve({
        online: Array.filter($.model.online, (entry) => entry.player !== player),
        open: closing($.model.open, player),
        where: Array.filter($.model.where, (entry) => entry.player !== player),
        linking: Array.filter($.model.linking, (entry) => entry.player !== player),
        greeted: Array.filter($.model.greeted, (greeted) => greeted !== player),
        codes: Array.filter($.model.codes, (issued) => issued.player !== player),
        looking: Array.filter($.model.looking, (asked) => asked !== player),
      }),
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
    LoginIssued: ($, { player, code, expiresAt }) => {
      const linked = Option.exists(placesOf($.model.where, player), (places) => places._tag === "Known" && places.linked);
      return $.evolve({
        loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player),
        codes: [...Array.filter($.model.codes, (issued) => issued.player !== player), { player, code, expiresAt }],
        // A dialog showing the old code shows the new one in place.
        open: isOpen($.model.open, player, "login") ? $.model.open : opening($.model.open, player, "login"),
        // Until they use it, the hub asks now and then whether they did.
        linking: linked || Array.some($.model.linking, (entry) => entry.player === player)
          ? $.model.linking
          : [...$.model.linking, { player, at: $.model.now + firstPoll }],
      });
    },
    LoginFailed: ($, { player, reason }) =>
      $.evolve({
        loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player),
        open: isOpen($.model.open, player, "login") ? closing($.model.open, player) : $.model.open,
      }).run(Tell.make({ player, text: `No login code right now: ${reason}` })),
    HelpRequested: ($, { player }) => $.evolve({ open: opening($.model.open, player, "help") }),
    DialogClosed: ($, { player }) => $.evolve({ open: closing($.model.open, player) }),
    NetworksRequested: ($, { player }) => {
      const places = placesOf($.model.where, player);
      const known = Option.exists(places, (at) => at._tag === "Known");
      // What the API said a moment ago is shown as it is; asked once at a time however often the player asks.
      const recent = Option.exists(places, (at) => at._tag === "Known" && $.model.now - at.at < fresh);
      const { looking, commands } = recent ? { looking: $.model.looking, commands: [] } : lookingUp($.model.looking, [player]);
      return $.evolve({
        open: opening($.model.open, player, "networks"),
        // What the hub knew stays shown while it asks again.
        where: known ? $.model.where : placing($.model.where, player, { _tag: "Looking" }),
        looking,
      }).run(...commands);
    },
    NetworksFound: ($, { player, linked, networks, truncated }) => {
      const online = Array.findFirst($.model.online, (entry) => entry.player === player);
      const answered = $.evolve({ looking: Array.filter($.model.looking, (asked) => asked !== player) });
      if (Option.isNone(online)) return answered;
      const placed = answered.evolve({ where: placing($.model.where, player, { _tag: "Known", linked, networks, truncated, at: $.model.now }) });
      if (!linked) return placed;
      // Linked: whatever code they hold, the hub stops asking whether they used it.
      const found = placed.evolve({ linking: Array.filter($.model.linking, (entry) => entry.player !== player) });
      if ($.model.greeted.includes(player)) return found;
      // Linked just now, with the code the hub gave them: their networks open in place of the code.
      const justLinked = Array.some($.model.linking, (entry) => entry.player === player);
      return found.evolve({
        greeted: [...$.model.greeted, player],
        open: justLinked ? opening($.model.open, player, "networks") : $.model.open,
      }).run(Greet.make({ player, name: online.value.name, networks, truncated, login: justLinked }));
    },
    NetworksUnknown: ($, { player, reason }) => {
      const answered = $.evolve({ looking: Array.filter($.model.looking, (asked) => asked !== player) });
      return Option.exists(placesOf($.model.where, player), (places) => places._tag === "Looking")
        ? answered.evolve({ where: placing($.model.where, player, { _tag: "Unknown", reason }) })
        : answered;
    },
    JoinRequested: ($, { player, network }) => {
      const answer = Option.flatMap(placesOf($.model.where, player), (at) => (at._tag === "Known" ? Option.some(at) : Option.none()));
      if (Option.isNone(answer)) {
        // No answer yet, as after a deploy: the hub asks, and the player clicks again.
        const { looking, commands } = lookingUp($.model.looking, [player]);
        return $.evolve({ looking }).run(Tell.make({ player, text: "Looking up your networks: try again in a moment" }), ...commands);
      }
      const known = Array.findFirst(answer.value.networks, (entry) => entry.name === network);
      if (Option.isNone(known)) {
        return $.run(Tell.make({ player, text: `${network} is not one of your networks` }));
      }
      if (!known.value.deployed) {
        return $.run(Tell.make({ player, text: `Nothing is deployed to ${network} yet: run mk deploy in its project` }));
      }
      const { address } = known.value;
      return address === undefined
        ? $.run(Tell.make({ player, text: `This hub does not know where ${network} is` }))
        : $.evolve({ open: closing($.model.open, player) }).run(Transfer.make({ player, network, address }));
    },
    Ticked: ($, { now }) => {
      const time = Departures.clock(now);
      const codes = Array.filter($.model.codes, (issued) => issued.expiresAt > now);
      // Who holds a code, until it runs out, is asked about when due; who holds none any more is not.
      const holding = Array.filter($.model.linking, (entry) => Array.some(codes, (issued) => issued.player === entry.player));
      const due = Array.filter(holding, (entry) => entry.at <= now);
      const linking = due.length === 0 && holding.length === $.model.linking.length
        ? $.model.linking
        : Array.map(holding, (entry) => (entry.at <= now ? { player: entry.player, at: now + pollEvery } : entry));
      // A player the hub is asking for already is asked for again at the next turn.
      const { looking, commands } = lookingUp($.model.looking, Array.map(due, (entry) => entry.player));
      const ticked = $.evolve({ now, codes: codes.length === $.model.codes.length ? $.model.codes : codes, linking, looking }).run(...commands);
      return time === $.model.time ? ticked : ticked.evolve({ time, board: retarget($.model, { time }) });
    },
    Flapped: ($) => (Board.turning($.model.board) ? $.evolve({ board: Board.step($.model.board) }) : $),
  },
});
