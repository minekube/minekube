/**
 * The dashboard of `mk dev` as frames of text: the same events plain output prints, drawn to fit any terminal, keys
 * that change the view, and who gets it at all.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option } from "effect";
import { present } from "./audience.ts";
import { frame, Model, plainText, press, View } from "./dashboard.ts";
import type { DevEvent } from "./dev-events.ts";

const sha = "3f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";
const at = Date.UTC(2026, 11, 7, 12, 0, 0);

const session: DevEvent = {
  _tag: "Session",
  project: "tui-game",
  root: "/work/tui-game",
  bundles: [{ name: "tui-game", platform: "paper" }],
  network: "dev",
  api: "http://localhost:5076",
  joins: "localhost:25865",
  instances: ["main"],
  servers: [{ name: "dev server", platform: "paper", address: "localhost:25869", command: "mk server" }],
};

const running = (): Model => {
  const model = new Model();
  const events: ReadonlyArray<DevEvent> = [
    session,
    { _tag: "Installed", name: "tui-game", platform: "paper", bytes: 43_008, duration: 812, files: ["/x/server/plugins/Minekube/games/tui-game.js"], sha256: sha },
    { _tag: "InstanceStatus", name: "main", phase: "Ready", desired: "Running", players: 1, maxPlayers: 20, bundles: [] },
    { _tag: "InstanceStatus", name: "main", phase: "Ready", desired: "Running", players: 1, maxPlayers: 20, bundles: [sha] },
    { _tag: "ServerStatus", name: "dev server", up: false, players: 0, maxPlayers: 0 },
    { _tag: "Log", source: "build", level: "error", text: "tui-game: install failed: the disk is full" },
    { _tag: "Log", source: "dev", level: "warn", text: "Warning: the instances of vite.config.ts are not ensured" },
  ];
  Array.forEach(events, (event, index) => model.apply(event, at + index * 1000));
  return model;
};

const text = (model: Model, view: View, columns: number, rows: number) => Array.map(frame({ model, view, size: { columns, rows }, now: at + 60_000 }), plainText);

const key = (name: string, input?: string, ctrl = false) => ({ input: Option.fromUndefinedOr(input), key: { name, ctrl, meta: false, shift: false } });

describe("the dashboard", () => {
  test("fills the terminal exactly, at every size", () => {
    for (const [columns, rows] of [[80, 24], [160, 48], [40, 10], [60, 15], [20, 5]] as const) {
      const lines = text(running(), new View(), columns, rows);
      expect(lines).toHaveLength(rows);
      for (const line of lines) expect(Bun.stringWidth(line)).toBe(columns);
    }
  });

  test("shows where players join, each server's state, revision and players, and the log", () => {
    const lines = Array.join(text(running(), new View(), 120, 30), "\n");
    expect(lines).toContain("tui-game");
    expect(lines).toContain("localhost:25865");
    expect(lines).toMatch(/main\s+instance\s+ready\s+1\/20\s+3f2a91c0 ✓/u);
    expect(lines).toMatch(/dev server .* not running .*mk server starts it/u);
    expect(lines).toContain("1 player online");
    expect(lines).toContain("install failed: the disk is full");
  });

  test("logs no escape sequence or control character a line carries, as lines mode prints none", () => {
    const model = new Model();
    model.apply({ _tag: "Log", source: "server", level: "info", text: "\u001b]52;c;aGk=\u0007copied \u001b]0;title\u0007titled \u001b]8;;https://x.example\u0007link\u001b]8;;\u0007 \rforged\u0000\u0007 tab\tkept" }, 0);
    expect(Array.map(model.log, (entry) => entry.text)).toEqual(["copied titled link forged tab\tkept"]);
  });

  test("filters the log, and keeps errors and warnings alone on e", () => {
    const view = new View();
    const model = running();
    press({ view, input: key("e", "e"), actions: [], page: 10 });
    const errors = Array.join(text(model, view, 120, 30), "\n");
    expect(errors).toContain("the disk is full");
    expect(errors).not.toContain("installed 42 KB");
    press({ view, input: key("e", "e"), actions: [], page: 10 });
    press({ view, input: key("", "/"), actions: [], page: 10 });
    for (const char of "disk") press({ view, input: key(char, char), actions: [], page: 10 });
    expect(view.filter).toBe("disk");
    press({ view, input: key("return"), actions: [], page: 10 });
    const filtered = Array.join(text(model, view, 120, 30), "\n");
    expect(filtered).toContain("filter: disk");
    expect(filtered).not.toContain("not ensured");
  });

  test("quits on q and Ctrl-C, but q types into the filter", () => {
    const view = new View();
    expect(press({ view, input: key("q", "q"), actions: [], page: 10 })._tag).toBe("Quit");
    expect(press({ view, input: key("c", "\u0003", true), actions: [], page: 10 })._tag).toBe("Quit");
    press({ view, input: key("", "/"), actions: [], page: 10 });
    expect(press({ view, input: key("q", "q"), actions: [], page: 10 })._tag).toBe("None");
    expect(press({ view, input: key("c", "\u0003", true), actions: [], page: 10 })._tag).toBe("Quit");
  });

  test("hides the log on l, and starts an action by its key", () => {
    const view = new View();
    press({ view, input: key("l", "l"), actions: ["c"], page: 10 });
    expect(Array.join(text(running(), view, 80, 24), "\n")).not.toContain("── Log");
    expect(press({ view, input: key("c", "c"), actions: ["c"], page: 10 })).toEqual({ _tag: "Action", key: "c" });
  });
});

describe("who gets keys", () => {
  test("a person at a terminal; not a coding agent, a pipe, or --plain", () => {
    expect(present({ tui: false, plain: false, terminal: true, audience: "human" }).keys).toBe(true);
    expect(present({ tui: false, plain: false, terminal: true, audience: "agent" }).keys).toBe(false);
    expect(present({ tui: false, plain: false, terminal: false, audience: "human" }).keys).toBe(false);
    expect(present({ tui: false, plain: true, terminal: true, audience: "human" }).keys).toBe(false);
  });

  test("--tui asks for the dashboard even for an agent, but only at a terminal", () => {
    expect(present({ tui: true, plain: false, terminal: true, audience: "agent" }).keys).toBe(true);
    expect(present({ tui: true, plain: false, terminal: false, audience: "human" }).keys).toBe(false);
  });
});
