/**
 * The full-screen view's every key and message, without a terminal: the update is pure, so each test folds events and
 * presses keys on a Model and reads what it asks of `mk dev`.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option, String } from "effect";
import type { Message, Model } from "./model.ts";
import { buildFailed, fold, noon, noTarget, plan, running, start, starting, versions } from "./fixtures.ts";
import { ended, event, listed, listFailed, needsChoice, needsSetup, type Next, planned, press, setUpDone } from "./update.ts";
import { deployDocs } from "../deploy-setup.ts";
import { logRows, geometry, tabAt, tabRow } from "./panes.ts";
import { plain, wrap } from "./text.ts";

const size = { columns: 100, rows: 30 };

/** `key` pressed: a name as OpenTUI gives it, and what it typed. */
const key = (name: string, more: Partial<Omit<Message & { readonly _tag: "Pressed" }, "_tag">> = {}): Message & { readonly _tag: "Pressed" } => ({
  _tag: "Pressed",
  key: name,
  sequence: name.length === 1 ? name : "",
  ctrl: false,
  shift: false,
  meta: false,
  ...more,
});

/** Each key pressed in turn, with everything they asked for. */
const keys = (model: Model, ...pressed: ReadonlyArray<Message & { readonly _tag: "Pressed" }>): Next =>
  Array.reduce(pressed, { model, out: [] } as Next, (last, one) => {
    const next = press({ model: last.model, pressed: one });
    return { model: next.model, out: [...last.out, ...next.out] };
  });

const ctrlC = key("c", { ctrl: true, sequence: "\u0003" });
const typing = (text: string) => Array.map(Array.fromIterable(text), (char) => key(char));

describe("stopping", () => {
  test("Ctrl-C asks the session to stop, again forces it, a third time ends mk at once", () => {
    const model = fold({ model: start(size), events: running });
    const first = keys(model, ctrlC);
    expect(first.out).toEqual([{ _tag: "Stop" }]);
    expect(first.model.stopping).toBe("asked");
    expect(keys(first.model, ctrlC).out).toEqual([{ _tag: "Force" }]);
    expect(keys(first.model, ctrlC, ctrlC).out).toEqual([{ _tag: "Force" }, { _tag: "Exit" }]);
  });

  test("x stops too; the view closes once the session stopped as asked", () => {
    const asked = keys(fold({ model: start(size), events: running }), key("x"));
    expect(asked.out).toEqual([{ _tag: "Stop" }]);
    expect(ended({ model: asked.model, why: null }).out).toEqual([{ _tag: "Quit" }]);
  });

  test("a session that ends on its own stays on screen with why, until x", () => {
    const over = ended({ model: fold({ model: start(size), events: running }), why: "the relay exited with code 1" });
    expect(over.out).toEqual([]);
    expect(over.model.ended).toBe("the relay exited with code 1");
    expect(keys(over.model, key("c")).out).toEqual([]);
    expect(keys(over.model, key("x")).out).toEqual([{ _tag: "Quit" }]);
  });
});

describe("the keys", () => {
  test("c starts a client, says so while the session says it runs, and starts another once it exited", () => {
    const model = fold({ model: start(size), events: starting });
    const started = keys(model, key("c"));
    expect(started.out).toEqual([{ _tag: "Run", key: "c" }]);
    const playing = fold({ model: { ...started.model, running: [] }, events: [{ _tag: "ClientStatus", name: "Dev", state: "Starting" }] });
    const again = keys(playing, key("c"));
    expect(again.out).toEqual([]);
    expect(again.model.notice?.text).toBe("The client still runs: close its window, then c starts another");
    const exited = fold({ model: playing, events: [{ _tag: "ClientStatus", name: "Dev", state: "Exited" }] });
    expect(keys(exited, key("c")).out).toEqual([{ _tag: "Run", key: "c" }]);
  });

  test("p profiles the dev server, and says so while the profile runs", () => {
    const model = fold({ model: start(size), events: running });
    const started = keys(model, key("p"));
    expect(started.out).toEqual([{ _tag: "Run", key: "p" }]);
    const again = keys(started.model, key("p"));
    expect(again.out).toEqual([]);
    expect(again.model.notice?.text).toBe("p still runs; its lines are in the log");
  });

  test("d asks before it deploys, every time, naming where it goes", () => {
    const model = fold({ model: start(size), events: running });
    const asking = keys(model, key("d"));
    expect(asking.out).toEqual([{ _tag: "Plan", target: null }]);
    expect(asking.model.dialog).toEqual({ _tag: "Planning" });
    const shown = planned({ model: asking.model, plan });
    expect(shown.dialog).toEqual({ _tag: "Deploy", plan });
    expect(keys(shown, key("escape")).model.dialog).toBeNull();
    expect(keys(shown, key("escape")).out).toEqual([]);
    const confirmed = keys(shown, key("return"));
    expect(confirmed.out).toEqual([{ _tag: "Deploy", target: "prod" }]);
    // Asked again the next time.
    expect(keys({ ...confirmed.model, running: [] }, key("d")).model.dialog).toEqual({ _tag: "Planning" });
    // One deploy or rollback at a time.
    expect(keys(keys(confirmed.model, key("d")).model, key("return")).out).toEqual([]);
  });

  test("d without a target offers the account's networks or a new one, writes the target and deploys", () => {
    const asking = keys(fold({ model: start(size), events: running }), key("d"));
    const panel = needsSetup({ model: asking.model, setup: noTarget });
    expect(panel.dialog).toEqual({ _tag: "Setup", setup: noTarget, index: 0 });
    expect(keys(panel, key("o")).out).toEqual([{ _tag: "Open", url: deployDocs }]);
    expect(keys(panel, key("o")).model.dialog).toEqual(panel.dialog);
    // The network the project is named after, created now.
    const chosen = keys(panel, key("down"), key("return"));
    expect(chosen.out).toEqual([{ _tag: "SetUp", api: "https://api.minekube.com", target: "prod", network: "my-game", create: true, write: true }]);
    expect(chosen.model.dialog).toEqual({ _tag: "Planning" });
    // Confirmed in the panel: it deploys at once.
    const done = setUpDone({ model: chosen.model, plan });
    expect(done.out).toEqual([{ _tag: "Deploy", target: "prod" }]);
    expect(done.model.dialog).toBeNull();
    // Unless it would take bundles off servers, which the deploy dialog says first.
    expect(setUpDone({ model: chosen.model, plan: { ...plan, leaving: ["lobby (velocity)"] } }).model.dialog?._tag).toBe("Deploy");
    expect(keys(panel, key("up"), key("return")).out[0]).toMatchObject({ network: "my-game", create: true });
    expect(keys(panel, key("escape")).model.dialog).toBeNull();
  });

  test("a refusal with no fix to choose offers only the docs", () => {
    const asking = keys(fold({ model: start(size), events: running }), key("d"));
    const panel = needsSetup({ model: asking.model, setup: { ...noTarget, why: "notYours", network: "play", owned: [], create: null, reason: "play belongs to another account" } });
    expect(keys(panel, key("return")).out).toEqual([]);
    expect(keys(panel, key("o")).out).toEqual([{ _tag: "Open", url: deployDocs }]);
  });

  test("d with several targets asks which", () => {
    const asking = keys(fold({ model: start(size), events: running }), key("d"));
    const targets = [{ name: "staging", where: "every server in play-staging" }, { name: "prod", where: "every server in play" }];
    const choosing = needsChoice({ model: asking.model, targets });
    expect(choosing.dialog).toEqual({ _tag: "Targets", targets, index: 0 });
    const picked = keys(choosing, key("down"), key("return"));
    expect(picked.out).toEqual([{ _tag: "Plan", target: "prod" }]);
    expect(picked.model.dialog).toEqual({ _tag: "Planning" });
  });

  test("v lists the target's versions, the one it runs chosen; Enter rolls back to another", () => {
    const model = fold({ model: start(size), events: running });
    const asking = keys(model, key("v"));
    expect(asking.out).toEqual([{ _tag: "List" }]);
    expect(asking.model.dialog).toEqual({ _tag: "Listing" });
    const shown = listed({ model: asking.model, versions });
    expect(shown.dialog).toEqual({ _tag: "Versions", versions, index: 1 });
    expect(keys(shown, key("return")).model.notice?.text).toBe("prod runs 0b1c2d3e4f5a already");
    expect(keys(shown, key("return")).out).toEqual([]);
    const back = keys(shown, key("down"), key("return"));
    expect(back.out).toEqual([{ _tag: "Rollback", version: "5e6f7a8b9c0d" }]);
    expect(back.model.dialog).toBeNull();
    expect(keys(back.model, key("v")).out).toEqual([{ _tag: "List" }]);
    expect(listFailed({ model: asking.model, reason: "vite.config.ts has no targets" }).notice?.text).toBe("No versions: vite.config.ts has no targets");
  });

  test("y copies the join address", () => {
    expect(keys(fold({ model: start(size), events: running }), key("y")).out).toEqual([{ _tag: "Clipboard", text: "dev.localhost:26065" }]);
    expect(keys(start(size), key("y")).model.notice?.text).toBe("Nothing to copy yet: the session is still starting");
  });

  test("/ opens the console of a server that runs; Enter sends, ↑ recalls", () => {
    expect(keys(fold({ model: start(size), events: starting }), key("/")).model.notice?.text).toBe("No server runs yet to send a command to");
    const open = keys(fold({ model: start(size), events: running }), key("/"));
    expect(open.model.console).toEqual({ target: "main", text: "", recalled: -1 });
    const sent = keys(open.model, ...typing("/list"), key("return"));
    expect(sent.out).toEqual([{ _tag: "Send", target: "main", command: "list" }]);
    expect(sent.model.console?.text).toBe("");
    expect(keys(sent.model, key("up")).model.console?.text).toBe("list");
    expect(keys(sent.model, key("escape")).model.console).toBeNull();
    // A key typed into the console is not a key of the view.
    expect(keys(open.model, key("x")).out).toEqual([]);
  });

  test("? lists the commands; typing narrows them, Enter runs one", () => {
    const palette = keys(fold({ model: start(size), events: running }), key("?"), ...typing("deploy"));
    expect(palette.model.dialog).toEqual({ _tag: "Palette", query: "deploy", index: 0 });
    const ran = keys(palette.model, key("return"));
    expect(ran.out).toEqual([{ _tag: "Plan", target: null }]);
  });

  test("e opens the terminal editor $VISUAL names in place of the view, else the editor found", () => {
    const model = fold({ model: start(size), events: running });
    expect(keys({ ...model, terminalEditor: ["nvim"] }, key("e")).out).toEqual([{ _tag: "EditHere", command: ["nvim"], file: "src/game.ts" }]);
    const code = { id: "vscode", name: "Visual Studio Code", command: ["code"] };
    expect(keys({ ...model, editors: [code] }, key("e")).out).toEqual([{ _tag: "Edit", editor: code, remember: false }]);
    expect(keys(model, key("e")).model.notice?.text).toBe("No editor found: set $VISUAL to its command (code, cursor, zed, idea, nvim, …)");
  });
});

describe("the log", () => {
  test("wraps at a space when the word it cuts fits a row, and splits only a word longer than a row", () => {
    expect(wrap("[Minekube] [tui-game] BiConsumer.accept took 32.4 ms on the main thread", 35)).toEqual([
      "[Minekube] [tui-game]",
      "BiConsumer.accept took 32.4 ms on",
      "the main thread",
    ]);
    expect(wrap("see /a/very/long/path/that/is/longer/than/a/row/of/the/log", 30)).toEqual(["see /a/very/long/path/that/is/", "longer/than/a/row/of/the/log"]);
  });

  test("keeps the tab shown in the tab row, however many tabs there are", () => {
    const sources = ["host", "relay", "client", "deploy", "devtools"];
    const lines = Array.map(sources, (source, index) => ({ _tag: "Log" as const, source, level: "info" as const, text: `line ${index}` }));
    const model = { ...fold({ model: start(size), events: [...running, ...lines] }), tab: "devtools" };
    const row = plain(tabRow({ model, columns: 40 }));
    expect(row).toContain(" devtools ");
    expect(row).not.toContain(" All ");
    const column = String.indexOf(" devtools")(row);
    expect(Option.flatMap(column, (at) => tabAt({ model, column: at, columns: 40 }))).toEqual(Option.some("devtools"));
    expect(plain(tabRow({ model: { ...model, tab: "all" }, columns: 40 }))).toContain(" All ");
  });

  test("All leaves out a client's routine lines; the client's tab shows them", () => {
    const model = fold({ model: start(size), events: [...running, { _tag: "Log", source: "client", level: "info", text: "[Render thread/INFO]: Loaded 1290 recipes", detail: true }] });
    const all = Array.map(Array.filter(model.dev.log, (entry) => !entry.quiet), (entry) => entry.text);
    expect(all).not.toContain("[Render thread/INFO]: Loaded 1290 recipes");
    const { log } = geometry(model);
    const client = logRows({ model: { ...model, tab: "client" }, columns: log.columns, rows: log.rows });
    expect(Array.some(client.rows, (row) => Array.some(row, (part) => String.includes("Loaded 1290 recipes")(part.text)))).toBe(true);
  });

  test("scrolled up, it keeps the rows it shows while new lines come", () => {
    const model = keys(fold({ model: start(size), events: running }), key("pageup")).model;
    expect(model.scroll).toBeGreaterThan(0);
    const { log } = geometry(model);
    const before = logRows({ model, columns: log.columns, rows: log.rows }).rows;
    const later = event({ model, message: { _tag: "Event", event: { _tag: "Log", source: "main", level: "info", text: "a new line" }, at: noon + 99_000 } });
    expect(logRows({ model: later, columns: log.columns, rows: log.rows }).rows).toEqual(before);
    expect(keys(later, key("end")).model.scroll).toBe(0);
  });

  test("a failed build says what to fix, and the servers keep the last build", () => {
    const model = fold({ model: start(size), events: buildFailed });
    expect(model.dev.bundles[0]?.outcome).toEqual({ _tag: "Broken", reason: "src/game.ts:12:5 - error TS2322: Type 'string' is not assignable to type 'number'." });
    // Vite's error, and mk dev's line that the build failed.
    expect(model.dev.errors).toEqual({ build: 2 });
  });
});
