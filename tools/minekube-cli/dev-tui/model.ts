/**
 * What the full-screen view of `mk dev` holds, and the messages that change it: the session's state (`DevState`,
 * folded from its events) and what the person changed about the view, all Schema-typed, as Effect UI keeps a Model.
 */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { DevEvent } from "../dev-events.ts";
import { DevState } from "../dev-state.ts";
import { Editor } from "../editor.ts";
import { Choice, Setup } from "../deploy-setup.ts";

/** What `d` deploys, said before it does (`deployPlan`). */
export const Plan = Schema.Struct({
  target: Schema.String,
  where: Schema.String,
  api: Schema.String,
  commit: Schema.String,
  bundles: Schema.Array(Schema.String),
  /** What the deploy takes off the target's servers, a line each: none when every bundle stays. */
  leaving: Schema.Array(Schema.String),
});
export type Plan = typeof Plan.Type;

/** The versions `v` lists (`versionsPlan`): the target's, newest first, the one it runs `live`. */
export const Versions = Schema.Struct({
  target: Schema.String,
  where: Schema.String,
  versions: Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.Finite, by: Schema.String, about: Schema.String, live: Schema.Boolean })),
});
export type Versions = typeof Versions.Type;

/** A dialog over the screen: the keys go to it until it closes. */
export const Dialog = Schema.Union([
  Schema.TaggedStruct("Palette", { query: Schema.String, index: Schema.Int }),
  Schema.TaggedStruct("Planning", {}),
  Schema.TaggedStruct("Deploy", { plan: Plan }),
  /** What a deploy needs first (no target, no network), with the fix to choose: `index` among its networks. */
  Schema.TaggedStruct("Setup", { setup: Setup, index: Schema.Int }),
  /** Which of several targets `d` deploys to. */
  Schema.TaggedStruct("Targets", { targets: Schema.Array(Choice), index: Schema.Int }),
  Schema.TaggedStruct("Listing", {}),
  Schema.TaggedStruct("Versions", { versions: Versions, index: Schema.Int }),
  Schema.TaggedStruct("Editors", { index: Schema.Int, change: Schema.Boolean }),
]);
export type Dialog = typeof Dialog.Type;

export const Model = Schema.Struct({
  dev: DevState,
  columns: Schema.Int,
  rows: Schema.Int,
  now: Schema.Finite,
  /** Whose lines the log shows: `all`, or one source. */
  tab: Schema.String,
  /** Only errors and warnings. */
  errorsOnly: Schema.Boolean,
  /** Rows scrolled up from the newest; 0 follows the log. */
  scroll: Schema.Int,
  /** What the log is filtered by, and whether it is being typed. */
  find: Schema.NullOr(Schema.Struct({ text: Schema.String, typing: Schema.Boolean })),
  /** The console's command line while it is open. */
  console: Schema.NullOr(Schema.Struct({ target: Schema.String, text: Schema.String, recalled: Schema.Int })),
  history: Schema.Array(Schema.String),
  dialog: Schema.NullOr(Dialog),
  /** The keys whose actions run. */
  running: Schema.Array(Schema.String),
  /** Said in place of the keys for a few seconds. */
  notice: Schema.NullOr(Schema.Struct({ text: Schema.String, until: Schema.Finite, bad: Schema.Boolean })),
  /** How far stopping went: asked, forced, or not at all. */
  stopping: Schema.Literals(["no", "asked", "forced"]),
  /** Why the session ended, while the view still shows it. */
  ended: Schema.NullOr(Schema.String),
  /** The editor `e` opens, and every one found. */
  editor: Schema.NullOr(Editor),
  editors: Schema.Array(Editor),
  /** The file of the game a person edits, as `vite.config.ts` names its entry. */
  entry: Schema.NullOr(Schema.String),
  /** The terminal editor `$VISUAL` or `$EDITOR` names, which `e` opens in place of the view. */
  terminalEditor: Schema.NullOr(Schema.Array(Schema.String)),
  /** The time zone the view tells times in: this machine's. */
  zone: Schema.String,
});
export type Model = typeof Model.Type;

/** What starts the view: the terminal's size, the editors, and the game's entry file. */
export const Props = Schema.Struct({
  columns: Schema.Int,
  rows: Schema.Int,
  now: Schema.Finite,
  editor: Schema.NullOr(Editor),
  editors: Schema.Array(Editor),
  entry: Schema.NullOr(Schema.String),
  terminalEditor: Schema.NullOr(Schema.Array(Schema.String)),
  zone: Schema.String,
  /** Whether the terminal is dark or light, as it answered when asked. */
  theme: Schema.Literals(["dark", "light"]),
});
export type Props = typeof Props.Type;

export const Message = UiSchema.TaggedEnum({
  /** Something the session told, at `at`. */
  Event: { event: DevEvent, at: Schema.Finite },
  /** The session ended: stopped as asked (`why` null), or failed. */
  Ended: { why: Schema.NullOr(Schema.String) },
  Tick: { now: Schema.Finite },
  Resized: { columns: Schema.Int, rows: Schema.Int },
  Pressed: {
    key: Schema.String,
    sequence: Schema.String,
    ctrl: Schema.Boolean,
    shift: Schema.Boolean,
    meta: Schema.Boolean,
  },
  Pasted: { text: Schema.String },
  /** The wheel over the log: rows up (positive) or down. */
  Scrolled: { rows: Schema.Int },
  /** A click on a source's tab. */
  ClickedTab: { tab: Schema.String },
  /** An action a key started has ended. */
  Finished: { key: Schema.String },
  /** Something to say in place of the keys. */
  Told: { text: Schema.String, bad: Schema.Boolean },
  Planned: { plan: Plan },
  PlanFailed: { reason: Schema.String },
  /** `d` cannot deploy until what `setup` says is done. */
  NeedsSetup: { setup: Setup },
  /** `d` has several targets to deploy to. */
  NeedsChoice: { targets: Schema.Array(Choice) },
  /** The fix is done (the target written, the network created): what the deploy now does. */
  SetUpDone: { plan: Plan },
  Listed: { versions: Versions },
  ListFailed: { reason: Schema.String },
});
export type Message = typeof Message.Type;

/**
 * What the view asks `mk dev` to do; `Act` (`act.ts`) runs it. Each comes back as messages: the events of what it
 * started, then `Finished` for an action of a key.
 */
export const Act = Schema.Union([
  /** The action of `key`, as the lines start it (`c`, `r`, `t`, `o`). */
  Schema.TaggedStruct("Run", { key: Schema.String }),
  /** The deploy the dialog showed to `target`, then its rollout. */
  Schema.TaggedStruct("Deploy", { target: Schema.String }),
  /**
   * The fix of a setup: `network` created where `create`, `target` written to `vite.config.ts` with it where `write`;
   * then the plan of the deploy, as `SetUpDone`.
   */
  Schema.TaggedStruct("SetUp", { api: Schema.String, target: Schema.String, network: Schema.String, create: Schema.Boolean, write: Schema.Boolean }),
  /** A page in the browser. */
  Schema.TaggedStruct("Open", { url: Schema.String }),
  /** The target back to `version`, then its rollout. */
  Schema.TaggedStruct("Rollback", { version: Schema.String }),
  /** A command for a server's console. */
  Schema.TaggedStruct("Send", { target: Schema.String, command: Schema.String }),
  /** The project in an editor with a window, remembered as the one `e` opens where `remember`. */
  Schema.TaggedStruct("Edit", { editor: Editor, remember: Schema.Boolean }),
  /** A file in the terminal editor `$VISUAL` or `$EDITOR` names, the view giving it the terminal until it exits. */
  Schema.TaggedStruct("EditHere", { command: Schema.Array(Schema.String), file: Schema.String }),
  /** What `d` would deploy to `target`, or to the only target there is. */
  Schema.TaggedStruct("Plan", { target: Schema.NullOr(Schema.String) }),
  /** The target's versions, for `v`. */
  Schema.TaggedStruct("List", {}),
  Schema.TaggedStruct("Stop", {}),
  Schema.TaggedStruct("Force", {}),
  /** A third Ctrl-C: mk ends at once. */
  Schema.TaggedStruct("Exit", {}),
]);
export type Act = typeof Act.Type;
