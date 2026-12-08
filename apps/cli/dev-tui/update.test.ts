/**
 * The full-screen view's every key and message, without a terminal: the update is pure, so each test folds events and
 * presses keys on a Model and reads what it asks of `mk dev`.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option, String } from "effect";
import type { Message, Model } from "./model.ts";
import { buildFailed, fold, noon, running, start, starting } from "./fixtures.ts";
import { docsUrl, ended, event, type Next, press } from "./update.ts";
import { logRows, geometry, tabAt, tabRow, tabsOf } from "./panes.ts";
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
  test("p profiles the stack's first server, and says so while the profile runs", () => {
    const model = fold({ model: start(size), events: running });
    const started = keys(model, key("p"));
    expect(started.out).toEqual([{ _tag: "Run", key: "p" }]);
    const again = keys(started.model, key("p"));
    expect(again.out).toEqual([]);
    expect(again.model.notice?.text).toBe("p still runs; its lines are in the log");
  });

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

  test("d, v, r and t are no keys: deploying is mk deploy, and the stack redeploys on every save", () => {
    const model = fold({ model: start(size), events: running });
    for (const char of ["d", "v", "r", "t"]) expect(keys(model, key(char)).out).toEqual([]);
  });

  test("o opens the docs of local development", () => {
    expect(keys(fold({ model: start(size), events: running }), key("o")).out).toEqual([{ _tag: "Open", url: docsUrl }]);
  });

  test("y copies the join address", () => {
    expect(keys(fold({ model: start(size), events: running }), key("y")).out).toEqual([{ _tag: "Clipboard", text: "tui-game.localhost:26065" }]);
    expect(keys(start(size), key("y")).model.notice?.text).toBe("Nothing to copy yet: the session is still starting");
  });

  test("/ opens the console of a server that runs; Enter sends, ↑ recalls", () => {
    expect(keys(fold({ model: start(size), events: starting }), key("/")).model.notice?.text).toBe("No server runs yet to send a command to");
    const open = keys(fold({ model: start(size), events: running }), key("/"));
    expect(open.model.console).toEqual({ target: "tui-game/main", text: "", recalled: -1 });
    const sent = keys(open.model, ...typing("/list"), key("return"));
    expect(sent.out).toEqual([{ _tag: "Send", target: "tui-game/main", command: "list" }]);
    expect(sent.model.console?.text).toBe("");
    expect(keys(sent.model, key("up")).model.console?.text).toBe("list");
    expect(keys(sent.model, key("escape")).model.console).toBeNull();
    // A key typed into the console is not a key of the view.
    expect(keys(open.model, key("x")).out).toEqual([]);
  });

  test("? lists the commands; typing narrows them, Enter runs one", () => {
    const palette = keys(fold({ model: start(size), events: starting }), key("?"), ...typing("client"));
    expect(palette.model.dialog).toEqual({ _tag: "Palette", query: "client", index: 0 });
    const ran = keys(palette.model, key("return"));
    expect(ran.out).toEqual([{ _tag: "Run", key: "c" }]);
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
    const sources = ["host", "relay", "client", "daemon", "devtools"];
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

  test("a failed save says what to fix, and counts its error under the stack", () => {
    const model = fold({ model: start(size), events: buildFailed });
    expect(model.dev.resources["game"]?.status).toBe("failed");
    expect(model.dev.errors).toEqual({ stack: 1 });
  });

  test("the stack's lines have a tab, and each server's by its network and name", () => {
    const model = fold({ model: start(size), events: running });
    expect(tabsOf(model).slice(0, 3)).toEqual(["all", "stack", "tui-game/main"]);
  });
});
