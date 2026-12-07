import { Schemas } from "@minekube/minestom-types/schemas";
import { Array, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";

// The hub's rules, with no server in sight: this module imports no Java, so Stories and replays run in Bun.
// Players are what Minestom identifies them by, `Player.getUuid()`, in its generated data form.
const PlayerId = Schemas["java.util.UUID"];

export const HubMessage = UiSchema.TaggedEnum({
  /** A player arrived in the hub. */
  Joined: { player: PlayerId, name: Schema.String },
  /** A player asked for a login code: `/login`, or `[Log in]` in the chat. */
  LoginRequested: { player: PlayerId, name: Schema.String },
  /** The Minekube API gave the player a login code, good until `expiresAt` (Unix ms). */
  LoginIssued: { player: PlayerId, code: Schema.String, expiresAt: Schema.Finite },
  /** The Minekube API gave no code. */
  LoginFailed: { player: PlayerId, reason: Schema.String },
});

/** Makes the world a calm place to arrive in: always day, a clear sky. */
export class Prepare extends Command.Service<Prepare>()("hub/Prepare", {}) {}

/** Tells a player where they are, with `[Log in]`; `returning` when the hub welcomed them before. */
export class Welcome extends Command.Service<Welcome>()("hub/Welcome", {
  args: { player: PlayerId, name: Schema.String, returning: Schema.Boolean },
}) {}

/**
 * Asks the Minekube API for a one-time login code for the player, as Minekube's login server: Mojang authenticated
 * them when they joined, in online mode. Answers `LoginIssued` or `LoginFailed`.
 */
export class IssueLoginCode extends Command.Service<IssueLoginCode>()("hub/IssueLoginCode", {
  args: { player: PlayerId, name: Schema.String },
  success: HubMessage,
}) {}

/** Shows the player their code, to copy into `mk login`. */
export class ShowLoginCode extends Command.Service<ShowLoginCode>()("hub/ShowLoginCode", {
  args: { player: PlayerId, code: Schema.String, expiresAt: Schema.Finite },
}) {}

/** Tells the player something went wrong. */
export class Tell extends Command.Service<Tell>()("hub/Tell", {
  args: { player: PlayerId, text: Schema.String },
}) {}

export const Hub = Component.define({
  name: "Hub",
  model: Schema.Struct({
    /** Players welcomed since this version of the hub started, each once: who comes again is welcomed back. */
    seen: Schema.Array(PlayerId),
    /** Players waiting for a login code; asking again meanwhile asks the API once. */
    loggingIn: Schema.Array(PlayerId),
  }),
  message: HubMessage,
}).logic({
  init: ($) => $.set({ seen: [], loggingIn: [] }).run(Prepare.make()),
  update: {
    Joined: ($, { player, name }) =>
      $.model.seen.includes(player)
        ? $.run(Welcome.make({ player, name, returning: true }))
        : $.evolve({ seen: [...$.model.seen, player] }).run(Welcome.make({ player, name, returning: false })),
    LoginRequested: ($, { player, name }) =>
      $.model.loggingIn.includes(player)
        ? $
        : $.evolve({ loggingIn: [...$.model.loggingIn, player] }).run(IssueLoginCode.make({ player, name })),
    LoginIssued: ($, { player, code, expiresAt }) =>
      $.evolve({ loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player) }).run(ShowLoginCode.make({ player, code, expiresAt })),
    LoginFailed: ($, { player, reason }) =>
      $.evolve({ loggingIn: Array.filter($.model.loggingIn, (waiting) => waiting !== player) })
        .run(Tell.make({ player, text: `No login code right now: ${reason}` })),
  },
});
