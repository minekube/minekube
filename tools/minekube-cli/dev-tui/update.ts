/**
 * How the full-screen view answers each message: pure, from the Model and the message to the next Model and what to
 * ask of `mk dev` (`Act`), the clipboard, or the terminal. The component (`screen.ts`) only turns those into Commands,
 * so a test drives the view's every key without a terminal.
 */
import { Array, Option, String } from "effect";
import { devServerSource } from "../dev-events.ts";
import { apply, empty, joinOf, readyServers, runningClients } from "../dev-state.ts";
import type { Editor } from "../editor.ts";
import type { Act, Message, Model, Plan, Props, Versions } from "./model.ts";
import { type Choice, deployDocs, type Setup, setupOptions } from "../deploy-setup.ts";
import { commandsMatching, geometry, logRows, passes, rowsOf, tabsOf } from "./panes.ts";

/** What a message asks for besides the next Model. */
export type Out = Act | { readonly _tag: "Clipboard"; readonly text: string } | { readonly _tag: "Quit" };

export interface Next {
  readonly model: Model;
  readonly out: ReadonlyArray<Out>;
}

const stay = (model: Model, ...out: ReadonlyArray<Out>): Next => ({ model, out });

/** The Model a view starts with: the session not known yet, the log following, nothing open. */
export const initial = (props: Props): Model => ({
  dev: empty,
  columns: props.columns,
  rows: props.rows,
  now: props.now,
  tab: "all",
  errorsOnly: false,
  scroll: 0,
  find: null,
  console: null,
  history: [],
  dialog: null,
  running: [],
  notice: null,
  stopping: "no",
  ended: null,
  editor: props.editor,
  editors: props.editors,
  entry: props.entry,
  terminalEditor: props.terminalEditor,
  zone: props.zone,
});

/** How long a notice shows in place of the keys. */
const noticeMillis = 5000;

/** `model` saying `text` in place of the keys for a while. */
export const notify = ({ model, text, bad }: { readonly model: Model; readonly text: string; readonly bad: boolean }): Model => ({
  ...model,
  notice: { text, bad, until: model.now + noticeMillis },
});

/** At most as many commands as the console remembers. */
const historyKeep = 50;

/** `scroll` held where the log has rows to show. */
const clamped = (model: Model, scroll: number): Model => {
  const { log } = geometry(model);
  return { ...model, scroll: logRows({ model: { ...model, scroll }, columns: log.columns, rows: log.rows }).scroll };
};

/** The servers whose console the view can send to: the fixed instances that run, and the dev server. */
export const consoleTargets = (model: Model): ReadonlyArray<string> =>
  Array.filter(readyServers(model.dev), (name) => name === devServerSource || model.dev.instances[name] !== undefined);

/** A key as the view reads it: its name, the character it typed (if any), and its modifiers. */
interface Key {
  readonly name: string;
  readonly char: Option.Option<string>;
  readonly ctrl: boolean;
}

const keyOf = (pressed: Message & { readonly _tag: "Pressed" }): Key => {
  const printable = pressed.sequence.length >= 1 && !pressed.ctrl && !pressed.meta && Bun.stringWidth(pressed.sequence) >= 1 && !/\p{Cc}/u.test(pressed.sequence);
  return { name: pressed.key, char: printable ? Option.some(pressed.sequence) : Option.none(), ctrl: pressed.ctrl };
};

/** `text` with the last character gone. */
const backspace = (text: string) => Array.join(Array.dropRight(Array.fromIterable(text), 1), "");

/** A line typed into a field: a character added, or one taken away; `None` for a key that is not typing. */
const typed = (text: string, key: Key): Option.Option<string> => {
  if (key.name === "backspace") return Option.some(backspace(text));
  if (key.ctrl && key.name === "u") return Option.some("");
  return Option.map(key.char, (char) => `${text}${char}`);
};

/** The first line of pasted text, without control characters. */
const pastedLine = (text: string) => String.replace(Array.headNonEmpty(String.split(text, /\r?\n/u)), /\p{Cc}/gu, "");

// Stopping.

/** Ctrl-C (or `x`): the first asks the session to stop, the second forces it, the third ends mk at once. */
const stop = (model: Model): Next => {
  if (model.ended !== null) return stay(model, { _tag: "Quit" });
  switch (model.stopping) {
    case "no":
      return stay({ ...model, stopping: "asked", dialog: null, console: null, find: model.find === null ? null : { ...model.find, typing: false } }, { _tag: "Stop" });
    case "asked":
      return stay({ ...model, stopping: "forced" }, { _tag: "Force" });
    case "forced":
      return stay(model, { _tag: "Exit" });
  }
};

// The keys.

const actionKeys = ["c", "r", "p", "t", "o"];

/** A key of the view, with no dialog, console or find taking the keys. */
const normal = (model: Model, key: Key): Next => {
  const char = Option.getOrElse(key.char, () => "");
  const { log } = geometry(model);
  const page = Math.max(1, log.rows - 1);
  switch (key.name) {
    case "up":
      return stay(clamped(model, model.scroll + 1));
    case "down":
      return stay(clamped(model, model.scroll - 1));
    case "pageup":
      return stay(clamped(model, model.scroll + page));
    case "pagedown":
      return stay(clamped(model, model.scroll - page));
    case "home":
      return stay(clamped(model, Number.MAX_SAFE_INTEGER));
    case "end":
      return stay({ ...model, scroll: 0 });
    case "left":
    case "right":
    case "tab": {
      const tabs = tabsOf(model);
      const at = Math.max(0, tabs.indexOf(model.tab));
      const step = key.name === "left" ? -1 : 1;
      return stay({ ...model, tab: tabs[(at + step + tabs.length) % tabs.length] ?? "all", scroll: 0 });
    }
    case "escape":
      return stay({ ...model, find: null, errorsOnly: false, scroll: 0 });
  }
  if (Option.isNone(key.char)) return stay(model);
  if (Array.contains(actionKeys, char)) {
    if (char === "c" && runningClients(model.dev).length > 0) return stay(notify({ model, text: "The client still runs: close its window, then c starts another", bad: false }));
    if (Array.contains(model.running, char)) return stay(notify({ model, text: `${char} still runs; its lines are in the log`, bad: false }));
    return stay({ ...model, running: [...model.running, char] }, { _tag: "Run", key: char });
  }
  switch (char) {
    case "x":
    case "q":
      return stop(model);
    case "d":
      return stay({ ...model, dialog: { _tag: "Planning" } }, { _tag: "Plan", target: null });
    case "v":
      return stay({ ...model, dialog: { _tag: "Listing" } }, { _tag: "List" });
    case "/": {
      const target = Array.head(consoleTargets(model));
      if (Option.isNone(target)) return stay(notify({ model, text: "No server runs yet to send a command to", bad: false }));
      return stay({ ...model, console: { target: target.value, text: "", recalled: -1 } });
    }
    case "f":
      return stay({ ...model, find: { text: model.find?.text ?? "", typing: true }, scroll: 0 });
    case "!":
      return stay({ ...model, errorsOnly: !model.errorsOnly, scroll: 0 });
    case "y": {
      const join = joinOf(model.dev);
      if (Option.isNone(join)) return stay(notify({ model, text: "Nothing to copy yet: the session is still starting", bad: false }));
      return stay(model, { _tag: "Clipboard", text: join.value });
    }
    case "e":
      return edit(model, false);
    case "E":
      return edit(model, true);
    case "?":
      return stay({ ...model, dialog: { _tag: "Palette", query: "", index: 0 } });
  }
  return stay(model);
};

/** `e` opens the project in the editor; `E` (`change`) picks the one `e` opens. */
const edit = (model: Model, change: boolean): Next => {
  if (!change && model.terminalEditor !== null && model.editor === null) {
    return stay(model, { _tag: "EditHere", command: model.terminalEditor, file: model.entry ?? "." });
  }
  if (!change && model.editor !== null) return stay(model, { _tag: "Edit", editor: model.editor, remember: false });
  if (model.editors.length === 0) {
    return stay(notify({ model, text: "No editor found: set $VISUAL to its command (code, cursor, zed, idea, nvim, …)", bad: false }));
  }
  if (!change && model.editors.length === 1) {
    const [only] = model.editors;
    if (only !== undefined) return stay({ ...model, editor: only }, { _tag: "Edit", editor: only, remember: false });
  }
  return stay({ ...model, dialog: { _tag: "Editors", index: 0, change } });
};

/** A key while a dialog is open: it takes them all. */
const inDialog = (model: Model, key: Key): Next => {
  const dialog = model.dialog;
  if (dialog === null) return stay(model);
  const close = { ...model, dialog: null };
  if (key.name === "escape") return stay(close);
  switch (dialog._tag) {
    case "Planning":
    case "Listing":
      return stay(model);
    case "Deploy":
      if (key.name === "return" || key.name === "linefeed") {
        if (releasing(model)) return stay(notify({ model: close, text: "A deploy or rollback still runs; its lines are under deploy", bad: false }));
        return stay({ ...close, running: [...model.running, "d"] }, { _tag: "Deploy", target: dialog.plan.target });
      }
      return stay(model);
    case "Setup": {
      const options = setupOptions(dialog.setup);
      if (key.name === "up" || key.name === "down") {
        return stay({ ...model, dialog: { ...dialog, index: (dialog.index + (key.name === "up" ? -1 : 1) + options.length) % Math.max(1, options.length) } });
      }
      if (Option.getOrElse(key.char, () => "") === "o") return stay(model, { _tag: "Open", url: deployDocs });
      if (key.name === "return" || key.name === "linefeed") {
        const picked = options[dialog.index];
        if (picked === undefined) return stay(model);
        if (releasing(model)) return stay(notify({ model: close, text: "A deploy or rollback still runs; its lines are under deploy", bad: false }));
        return stay({ ...model, dialog: { _tag: "Planning" } }, {
          _tag: "SetUp",
          api: dialog.setup.api,
          target: dialog.setup.target,
          network: picked.network,
          create: picked.create,
          write: dialog.setup.why === "noTarget",
        });
      }
      return stay(model);
    }
    case "Targets": {
      const count = dialog.targets.length;
      if (key.name === "up" || key.name === "down") {
        return stay({ ...model, dialog: { ...dialog, index: (dialog.index + (key.name === "up" ? -1 : 1) + count) % Math.max(1, count) } });
      }
      if (key.name === "return" || key.name === "linefeed") {
        const picked = dialog.targets[dialog.index];
        if (picked === undefined) return stay(close);
        return stay({ ...model, dialog: { _tag: "Planning" } }, { _tag: "Plan", target: picked.name });
      }
      return stay(model);
    }
    case "Versions": {
      const count = dialog.versions.versions.length;
      if (key.name === "up" || key.name === "down") {
        return stay({ ...model, dialog: { ...dialog, index: (dialog.index + (key.name === "up" ? -1 : 1) + count) % Math.max(1, count) } });
      }
      if (key.name === "return" || key.name === "linefeed") {
        const picked = dialog.versions.versions[dialog.index];
        if (picked === undefined) return stay(close);
        if (picked.live) return stay(notify({ model: close, text: `${dialog.versions.target} runs ${picked.id} already`, bad: false }));
        if (releasing(model)) return stay(notify({ model: close, text: "A deploy or rollback still runs; its lines are under deploy", bad: false }));
        return stay({ ...close, running: [...model.running, "v"] }, { _tag: "Rollback", version: picked.id });
      }
      return stay(model);
    }
    case "Editors": {
      const count = model.editors.length;
      if (key.name === "up" || key.name === "down") {
        return stay({ ...model, dialog: { ...dialog, index: (dialog.index + (key.name === "up" ? -1 : 1) + count) % Math.max(1, count) } });
      }
      if (key.name === "return" || key.name === "linefeed") {
        const picked: Editor | undefined = model.editors[dialog.index];
        if (picked === undefined) return stay(close);
        // Picked once among several: `e` opens it from now on, here and in the next session.
        return stay({ ...close, editor: picked }, { _tag: "Edit", editor: picked, remember: true });
      }
      return stay(model);
    }
    case "Palette": {
      const found = commandsMatching(dialog.query);
      if (key.name === "up" || key.name === "down") {
        return stay({ ...model, dialog: { ...dialog, index: (dialog.index + (key.name === "up" ? -1 : 1) + found.length) % Math.max(1, found.length) } });
      }
      if (key.name === "return" || key.name === "linefeed") {
        const chosen = found[Math.min(dialog.index, found.length - 1)];
        if (chosen === undefined || chosen.key === "?") return stay(close);
        if (chosen.key === "←→") return normal(close, { name: "right", char: Option.none(), ctrl: false });
        return normal(close, { name: chosen.key, char: Option.some(chosen.key), ctrl: false });
      }
      return Option.match(typed(dialog.query, key), {
        onNone: () => stay(model),
        onSome: (query) => stay({ ...model, dialog: { ...dialog, query, index: 0 } }),
      });
    }
  }
};

/** A key while the console's command line is open. */
const inConsole = (model: Model, key: Key): Next => {
  const line = model.console;
  if (line === null) return stay(model);
  switch (key.name) {
    case "escape":
      return stay({ ...model, console: null });
    case "return":
    case "linefeed": {
      const command = String.trim(String.replace(String.trim(line.text), /^\//u, ""));
      if (command === "") return stay(model);
      const history = Array.takeRight([...Array.filter(model.history, (old) => old !== command), command], historyKeep);
      return stay({ ...model, history, console: { ...line, text: "", recalled: -1 }, tab: model.tab === "all" ? "all" : line.target, scroll: 0 }, {
        _tag: "Send",
        target: line.target,
        command,
      });
    }
    case "tab": {
      const targets = consoleTargets(model);
      const at = targets.indexOf(line.target);
      return stay({ ...model, console: { ...line, target: targets[(at + 1) % Math.max(1, targets.length)] ?? line.target } });
    }
    case "up":
    case "down": {
      const count = model.history.length;
      if (count === 0) return stay(model);
      const from = line.recalled === -1 ? count : line.recalled;
      const recalled = Math.min(count, Math.max(0, from + (key.name === "up" ? -1 : 1)));
      return stay({ ...model, console: { ...line, recalled: recalled === count ? -1 : recalled, text: model.history[recalled] ?? "" } });
    }
  }
  return Option.match(typed(line.text, key), {
    onNone: () => stay(model),
    onSome: (text) => stay({ ...model, console: { ...line, text } }),
  });
};

/** A key while the text to find is typed. */
const inFind = (model: Model, key: Key): Next => {
  const find = model.find;
  if (find === null) return stay(model);
  if (key.name === "escape") return stay({ ...model, find: null });
  if (key.name === "return" || key.name === "linefeed") return stay({ ...model, find: find.text === "" ? null : { ...find, typing: false } });
  return Option.match(typed(find.text, key), {
    onNone: () => stay(model),
    onSome: (text) => stay({ ...model, find: { ...find, text }, scroll: 0 }),
  });
};

/** A key, to whatever takes the keys now: Ctrl-C always stops. */
export const press = ({ model, pressed }: { readonly model: Model; readonly pressed: Message & { readonly _tag: "Pressed" } }): Next => {
  const key = keyOf(pressed);
  if (key.ctrl && key.name === "c") return stop(model);
  if (model.ended !== null) return Option.contains(key.char, "x") || Option.contains(key.char, "q") || key.name === "escape" ? stay(model, { _tag: "Quit" }) : normalScroll(model, key);
  if (model.stopping !== "no") return normalScroll(model, key);
  if (key.ctrl && key.name === "p") return stay({ ...model, dialog: { _tag: "Palette", query: "", index: 0 } });
  if (model.dialog !== null) return inDialog(model, key);
  if (model.console !== null) return inConsole(model, key);
  if (model.find?.typing === true) return inFind(model, key);
  return normal(model, key);
};

/** While stopping, or stopped: the log still scrolls and changes tabs, nothing else. */
const normalScroll = (model: Model, key: Key): Next =>
  Array.contains(["up", "down", "pageup", "pagedown", "home", "end", "left", "right", "tab"], key.name) ? normal(model, key) : stay(model);

/** Pasted text, into whatever takes typing now. */
export const paste = ({ model, text }: { readonly model: Model; readonly text: string }): Next => {
  const line = pastedLine(text);
  if (model.dialog?._tag === "Palette") return stay({ ...model, dialog: { ...model.dialog, query: `${model.dialog.query}${line}`, index: 0 } });
  if (model.console !== null) return stay({ ...model, console: { ...model.console, text: `${model.console.text}${line}` } });
  if (model.find?.typing === true) return stay({ ...model, find: { ...model.find, text: `${model.find.text}${line}` } });
  return stay(model);
};

/**
 * `model` with a session event taken in. A log scrolled up stays on the rows it shows: it moves up by the rows the
 * event added to it.
 */
export const event = ({ model, message }: { readonly model: Model; readonly message: Message & { readonly _tag: "Event" } }): Model => {
  const dev = apply({ state: model.dev, event: message.event, at: message.at });
  const next = { ...model, dev };
  if (model.scroll === 0) return next;
  const { log } = geometry(next);
  const added = dev.log.length - model.dev.log.length;
  const fresh = added > 0 ? dev.log.slice(dev.log.length - added) : [];
  const rows = Array.reduce(Array.filter(fresh, passes(next)), 0, (sum, entry) => sum + rowsOf({ model: next, entry, columns: log.columns }));
  return { ...next, scroll: model.scroll + rows };
};

/** The session ended: stopped as asked, the view closes; else it stays and says why, until `x`. */
export const ended = ({ model, why }: { readonly model: Model; readonly why: string | null }): Next => {
  if (model.stopping !== "no" && why === null) return stay(model, { _tag: "Quit" });
  return stay({ ...model, ended: why ?? "it ended", dialog: null, console: null });
};

/** Whether a deploy or a rollback runs: one at a time, as the target has one deployment. */
const releasing = (model: Model) => Array.contains(model.running, "d") || Array.contains(model.running, "v");

/** The target's versions, read: the dialog lists them, the one it runs chosen. */
export const listed = ({ model, versions }: { readonly model: Model; readonly versions: Versions }): Model =>
  model.dialog?._tag === "Listing"
    ? { ...model, dialog: { _tag: "Versions", versions, index: Option.getOrElse(Array.findFirstIndex(versions.versions, (version) => version.live), () => 0) } }
    : model;

export const listFailed = ({ model, reason }: { readonly model: Model; readonly reason: string }): Model =>
  notify({ model: model.dialog?._tag === "Listing" ? { ...model, dialog: null } : model, text: `No versions: ${reason}`, bad: true });

/** `d` cannot deploy yet: the panel says why and offers the fix. */
export const needsSetup = ({ model, setup }: { readonly model: Model; readonly setup: Setup }): Model =>
  model.dialog?._tag === "Planning" ? { ...model, dialog: { _tag: "Setup", setup, index: 0 } } : model;

/** `d` has several targets: the panel asks which. */
export const needsChoice = ({ model, targets }: { readonly model: Model; readonly targets: ReadonlyArray<Choice> }): Model =>
  model.dialog?._tag === "Planning" ? { ...model, dialog: { _tag: "Targets", targets, index: 0 } } : model;

/**
 * The fix is done: the deploy goes at once, as confirmed in the panel, unless it would take bundles off servers, which
 * the deploy dialog then says before Enter.
 */
export const setUpDone = ({ model, plan }: { readonly model: Model; readonly plan: Plan }): Next => {
  if (model.dialog?._tag !== "Planning") return stay(model);
  if (plan.leaving.length > 0 || releasing(model)) return stay({ ...model, dialog: { _tag: "Deploy", plan } });
  return stay({ ...model, dialog: null, running: [...model.running, "d"] }, { _tag: "Deploy", target: plan.target });
};

/** What `d` would deploy, read: the dialog asks before it does. */
export const planned = ({ model, plan }: { readonly model: Model; readonly plan: Plan }): Model => (model.dialog?._tag === "Planning" ? { ...model, dialog: { _tag: "Deploy", plan } } : model);

export const planFailed = ({ model, reason }: { readonly model: Model; readonly reason: string }): Model =>
  notify({ model: model.dialog?._tag === "Planning" ? { ...model, dialog: null } : model, text: `Not deploying: ${reason}`, bad: true });

export const resized = ({ model, columns, rows }: { readonly model: Model; readonly columns: number; readonly rows: number }): Model => clamped({ ...model, columns, rows }, model.scroll);

export const scrolled = ({ model, rows }: { readonly model: Model; readonly rows: number }): Model => clamped(model, model.scroll + rows);
