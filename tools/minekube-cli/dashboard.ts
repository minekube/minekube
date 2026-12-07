/**
 * The dashboard of `mk dev` for a person at a terminal: where players join, each server and fixed instance with its
 * state, bundle revision and last swap, the bundles, and the session's log, filterable, with keys for what comes next.
 * It renders the same `DevEvent` stream that plain output prints line by line (`dev-events.ts`).
 *
 * Built on Effect's `Terminal` (keys, resizes) and plain ANSI: no dependency, nothing native, the same on every
 * platform `mk` ships for. The session runs in a fiber of the dashboard's scope, so leaving the dashboard, by `q`,
 * Ctrl-C or a crash of the dashboard itself, stops what the session started before the terminal is given back.
 */
import { exitNow, givesBackOnExit } from "./processes.ts";
import { BunTerminal } from "@effect/platform-bun";
import { Array, Cause, Clock, DateTime, Deferred, Effect, Exit, Fiber, Option, Queue, Ref, Stream, String } from "effect";
import type { Terminal } from "effect";
import { type DevEvent, describe, devServerSource, type InstanceStatus, level, load, type Log, printable, revision, type ServerStatus, type Session, shows, source, stopLine } from "./dev-events.ts";

// Text with styles, fit to the terminal by display width.

export type Style = "bold" | "dim" | "inverse" | "red" | "yellow" | "green" | "cyan";

export interface Span {
  readonly text: string;
  readonly styles?: ReadonlyArray<Style>;
}

export type Line = ReadonlyArray<Span>;

const span = (text: string, ...styles: ReadonlyArray<Style>): Span => ({ text, styles });

const sgr: { readonly [S in Style]: string } = { bold: "1", dim: "2", inverse: "7", red: "31", yellow: "33", green: "32", cyan: "36" };

/** Styles that are colors, which NO_COLOR drops; bold, dim and inverse stay. */
const colors: ReadonlyArray<Style> = ["red", "yellow", "green", "cyan"];

/** How many columns `text` takes in a terminal. */
const columnsOf = (text: string) => Bun.stringWidth(text);

/** `text` in at most `columns` columns, ending in `…` where it was cut. */
const cut = (text: string, columns: number): string => {
  if (columns <= 0) return "";
  if (columnsOf(text) <= columns) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    const width = columnsOf(char);
    if (used + width > columns - 1) break;
    out += char;
    used += width;
  }
  return `${out}…`;
};

/** The line in exactly `columns` columns: cut where it is longer, padded with spaces in `fill` where it is shorter. */
const fit = (line: Line, columns: number, fill: ReadonlyArray<Style> = []): Line => {
  const out: Array<Span> = [];
  let used = 0;
  for (const part of line) {
    const room = columns - used;
    if (room <= 0) break;
    const text = cut(part.text, room);
    out.push({ ...part, text });
    used += columnsOf(text);
  }
  if (used < columns) out.push({ text: String.repeat(" ", columns - used), styles: fill });
  return out;
};

/** The line as the terminal shows it, colors left out without `color` (NO_COLOR). */
const paint = (line: Line, color: boolean) =>
  Array.join(Array.map(line, (part) => {
    const styles = Array.filter(part.styles ?? [], (style) => color || !Array.contains(colors, style));
    return styles.length === 0 ? part.text : `\u001b[${Array.join(Array.map(styles, (style) => sgr[style]), ";")}m${part.text}\u001b[0m`;
  }), "");

/** A line's text, unstyled. */
export const plainText = (line: Line) => Array.join(Array.map(line, (part) => part.text), "");

/** `text` without terminal escapes and control characters, as lines mode prints it: no line sets the clipboard or the title. */
const stripped = (text: string) => printable(text);

// What the dashboard knows, folded from the events.

/** A line of the log, when it came and how bad it is. */
export interface Entry {
  readonly at: number;
  readonly source: string;
  readonly level: Log["level"];
  readonly text: string;
}

interface Bundle {
  readonly platform: string;
  readonly at: number;
  readonly outcome: { readonly _tag: "Installed"; readonly bytes: number; readonly duration: number; readonly sha256: string } | { readonly _tag: "Failed" };
}

interface Instance {
  readonly status: InstanceStatus;
  /** When it last reported other bundles than before: a swap, players connected. */
  readonly swappedAt: Option.Option<number>;
}

/** The most log lines the dashboard keeps. */
const keep = 5000;

/** The session as the events so far tell it. */
export class Model {
  session = Option.none<Session>();
  readonly bundles = new Map<string, Bundle>();
  readonly instances = new Map<string, Instance>();
  readonly servers = new Map<string, ServerStatus>();
  deployed = Option.none<{ readonly revision: string; readonly at: number }>();
  /** When the dev server (Paper or Minestom, whose log mk dev follows) last swapped a bundle in. */
  serverSwappedAt = Option.none<number>();
  readonly log: Array<Entry> = [];
  stopping = false;
  /** Why the session ended, while the dashboard still shows it. */
  ended = Option.none<string>();

  /** Takes in `event`, which came at `at`. */
  apply(event: DevEvent, at: number) {
    switch (event._tag) {
      case "Session":
        this.session = Option.some(event);
        break;
      case "Installed":
        this.bundles.set(event.name, { platform: event.platform, at, outcome: { _tag: "Installed", bytes: event.bytes, duration: event.duration, sha256: event.sha256 } });
        break;
      case "BuildFailed":
      case "InstallFailed": {
        const before = this.bundles.get(event.name);
        this.bundles.set(event.name, { platform: before?.platform ?? "", at, outcome: { _tag: "Failed" } });
        break;
      }
      case "Deployed":
        this.deployed = Option.some({ revision: event.revision, at });
        break;
      case "InstanceStatus": {
        const before = this.instances.get(event.name);
        const swapped = before !== undefined && event.bundles.length > 0 && Array.join(before.status.bundles, ",") !== Array.join(event.bundles, ",");
        this.instances.set(event.name, { status: event, swappedAt: swapped ? Option.some(at) : (before?.swappedAt ?? Option.none()) });
        break;
      }
      case "ServerStatus":
        this.servers.set(event.name, event);
        break;
      case "Swapped": {
        if (event.server === devServerSource) this.serverSwappedAt = Option.some(at);
        const instance = this.instances.get(event.server);
        if (instance !== undefined) this.instances.set(event.server, { ...instance, swappedAt: Option.some(at) });
        break;
      }
      default:
        break;
    }
    const line = describe(event);
    if (Option.isSome(line) && shows("default")(event)) this.record(level(event), line.value, at, source(event));
  }

  /** Adds `text` to the log, a line of it each. */
  record(severity: Log["level"], text: string, at: number, from = "dev") {
    for (const line of String.split(stripped(text), /\r?\n/u)) {
      if (String.trim(line) !== "") this.log.push({ at, source: from, level: severity, text: line });
    }
    if (this.log.length > keep) this.log.splice(0, this.log.length - keep);
  }

  /** The SHA-256 of the newest build of a bundle of `platform`. */
  latest(platform: string): Option.Option<string> {
    for (const bundle of this.bundles.values()) {
      if (bundle.platform === platform && bundle.outcome._tag === "Installed") return Option.some(bundle.outcome.sha256);
    }
    return Option.none();
  }

  /** Whether `sha256` is the newest build of a bundle. */
  isLatest(sha256: string) {
    for (const bundle of this.bundles.values()) {
      if (bundle.outcome._tag === "Installed" && bundle.outcome.sha256 === sha256) return true;
    }
    return false;
  }

  /** When a bundle of `platform` was last installed. */
  installedAt(platform: string): Option.Option<number> {
    let newest = Option.none<number>();
    for (const bundle of this.bundles.values()) {
      if (bundle.platform === platform && bundle.outcome._tag === "Installed" && Option.getOrElse(newest, () => 0) < bundle.at) newest = Option.some(bundle.at);
    }
    return newest;
  }

  /** Every player on the instances and dev servers. */
  get players() {
    let players = 0;
    for (const { status } of this.instances.values()) players += status.players;
    for (const server of this.servers.values()) players += server.players;
    return players;
  }
}

/** What the person changed about the view. */
export class View {
  logs = true;
  filter = "";
  /** Typing a filter after `/`. */
  editing = false;
  errorsOnly = false;
  /** Log lines scrolled up from the newest. */
  scroll = 0;
  notice = Option.none<{ readonly text: string; readonly until: number }>();

  /** Shows `text` in place of the key hints for a few seconds. */
  tell(text: string, now: number) {
    this.notice = Option.some({ text, until: now + 4000 });
  }
}

// The frame: one line per row of the terminal.

/** A time of day, as the clock on the wall shows it here. */
const clock = (at: number) => DateTime.formatLocal(DateTime.makeUnsafe(at), { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** How long ago `at` was, roughly. */
const ago = (at: number, now: number) => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
};

const pad = (text: string, columns: number) => `${cut(text, columns)}${String.repeat(" ", columns - columnsOf(cut(text, columns)))}`;

/** A section's title across the width: `── Servers ───…`. */
const rule = (title: string, columns: number, extra: Line = []): Line => {
  const head: Line = [span("── ", "dim"), span(title, "bold"), ...extra, span(" ")];
  return [...head, span(String.repeat("─", columns - columnsOf(plainText(head))), "dim")];
};

type Shown = "ready" | "starting" | "sleeping" | "stopping" | "failed" | "off";

const looks: { readonly [S in Shown]: { readonly mark: string; readonly styles: ReadonlyArray<Style> } } = {
  ready: { mark: "●", styles: ["green", "bold"] },
  starting: { mark: "◐", styles: ["yellow"] },
  sleeping: { mark: "○", styles: ["cyan"] },
  stopping: { mark: "◑", styles: ["yellow"] },
  failed: { mark: "✗", styles: ["red", "bold"] },
  off: { mark: "○", styles: ["dim"] },
};

/** An instance's phase as the dashboard names it. */
export const shown = (status: InstanceStatus): Shown => {
  switch (status.phase) {
    case "Ready":
      return "ready";
    case "Pending":
    case "Starting":
    case "Joined":
      return "starting";
    case "Stopped":
      return "sleeping";
    case "Failed":
      return "failed";
    default:
      return "stopping";
  }
};

/** A server row: mark, name, kind, state, players, revision, and what came last. */
const row = (columns: number, cells: {
  readonly state: Shown;
  readonly name: string;
  readonly kind: string;
  readonly label: string;
  readonly players: string;
  readonly revision: Line;
  readonly last: Line;
}): Line => {
  const look = looks[cells.state];
  const wide = columns >= 100;
  const narrow = columns < 64;
  return [
    span(` ${look.mark} `, ...look.styles),
    span(pad(cells.name, narrow ? 12 : 16), "bold"),
    ...(narrow ? [] : [span(pad(cells.kind, wide ? 18 : 16), "dim")]),
    span(pad(cells.label, narrow ? 10 : 12), ...look.styles),
    span(pad(cells.players, 8)),
    ...cells.revision,
    ...(wide ? cells.last : []),
  ];
};


/** The revision cell: the bundle revision, marked ✓ when it is the newest build, ↻ while that is still on its way. */
const revisionCell = (sha256: Option.Option<string>, current: boolean): Line =>
  Option.match(sha256, {
    onNone: () => [span(pad("-", 11), "dim")],
    onSome: (digest) => [span(revision(digest)), current ? span(" ✓ ", "green") : span(" ↻ ", "yellow")],
  });

/** The rows of the fixed instances and the dev servers. */
const serverRows = (model: Model, columns: number, now: number): Array<Line> => {
  if (Option.isNone(model.session)) {
    return [[span(Option.isSome(model.ended) ? "   Nothing started." : "   Setting up: the types, the local API, the relay and the instances…", "dim")]];
  }
  const session = model.session.value;
  const lines: Array<Line> = [];
  for (const name of session.instances) {
    const instance = model.instances.get(name);
    if (instance === undefined) {
      lines.push(row(columns, { state: "starting", name, kind: "instance", label: "ensuring", players: "-", revision: [], last: [] }));
      continue;
    }
    const { status } = instance;
    const state = shown(status);
    const sha256 = Array.findFirst(status.bundles, () => true);
    const label = state === "failed" && status.reason !== undefined ? `failed: ${status.reason}` : state;
    lines.push(row(columns, {
      state,
      name,
      kind: "instance",
      label,
      players: load(status),
      revision: revisionCell(sha256, Option.isSome(sha256) && model.isLatest(sha256.value)),
      last: Option.match(instance.swappedAt, {
        onNone: () => (state === "sleeping" ? [span("a login wakes it", "dim")] : []),
        onSome: (at) => [span(`swapped ${clock(at)} (${ago(at, now)})`, "dim")],
      }),
    }));
  }
  for (const server of session.servers) {
    const status = model.servers.get(server.name);
    const up = status?.up === true;
    // The dev network's log is not followed: its swap is when its bundle was installed.
    const installed = server.platform === "velocity" ? model.installedAt(server.platform) : Option.orElse(model.serverSwappedAt, () => model.installedAt(server.platform));
    lines.push(row(columns, {
      state: up ? "ready" : "off",
      name: server.name,
      kind: server.address,
      label: up ? "ready" : "not running",
      players: up && status !== undefined ? load(status) : "-",
      revision: up ? revisionCell(model.latest(server.platform), true) : [span(pad(`${server.command} starts it`, 24), "dim")],
      last: up ? Option.match(installed, { onNone: () => [], onSome: (at) => [span(`swapped ${clock(at)} (${ago(at, now)})`, "dim")] }) : [],
    }));
  }
  return lines;
};

/** A row per bundle: its newest build. */
const bundleRows = (model: Model, columns: number, now: number): Array<Line> => {
  if (Option.isNone(model.session)) return [];
  return Array.map(model.session.value.bundles, ({ name, platform }) => {
    const bundle = model.bundles.get(name);
    if (bundle === undefined) return [span(" ◐ ", "yellow"), span(pad(name, 16), "bold"), span(pad(platform, 10), "dim"), span("building…", "yellow")];
    if (bundle.outcome._tag === "Failed") {
      return [span(" ✗ ", "red", "bold"), span(pad(name, 16), "bold"), span(pad(platform, 10), "dim"), span("build failed: the servers keep the last build", "red")];
    }
    const { bytes, duration, sha256 } = bundle.outcome;
    return [
      span(" ● ", "green"),
      span(pad(name, 16), "bold"),
      span(pad(platform, 10), "dim"),
      span(pad(`${(bytes / 1024).toFixed(0)} KB`, 8)),
      span(`${revision(sha256)} `),
      span(columns >= 72 ? `built in ${duration} ms, ${clock(bundle.at)} (${ago(bundle.at, now)})` : ago(bundle.at, now), "dim"),
    ];
  });
};

/** Whether the log line passes the filter. */
const passes = (view: View) => (entry: Entry) =>
  (!view.errorsOnly || entry.level !== "info") && (view.filter === "" || String.includes(String.toLowerCase(view.filter))(String.toLowerCase(entry.text)));

const marks: { readonly [L in Log["level"]]: Span } = { info: span("  "), warn: span("! ", "yellow", "bold"), error: span("✗ ", "red", "bold") };

/** The log entry as lines `columns` wide, the text wrapped under itself. */
const wrapped = (entry: Entry, columns: number): Array<Line> => {
  const stamp = columns >= 50;
  const named = columns >= 70;
  const indent = (stamp ? 10 : 0) + (named ? 9 : 0) + 2;
  const room = Math.max(10, columns - indent - 1);
  const styles: ReadonlyArray<Style> = entry.level === "error" ? ["red"] : entry.level === "warn" ? ["yellow"] : [];
  const pieces: Array<string> = [];
  let rest = entry.text;
  while (columnsOf(rest) > room) {
    let piece = "";
    let used = 0;
    for (const char of rest) {
      const width = columnsOf(char);
      if (used + width > room) break;
      piece += char;
      used += width;
    }
    pieces.push(piece);
    rest = String.slice(rest, piece.length);
  }
  pieces.push(rest);
  return Array.map(pieces, (piece, index) => [
    span(" "),
    ...(stamp ? [span(index === 0 ? `${clock(entry.at)}  ` : String.repeat(" ", 10), "dim")] : []),
    ...(named ? [span(index === 0 ? `${pad(entry.source, 8)} ` : String.repeat(" ", 9), "cyan")] : []),
    index === 0 ? marks[entry.level] : span("  "),
    span(piece, ...styles),
  ]);
};

/** The log pane: its title and the `height - 1` lines that fit, the newest at the bottom unless scrolled. */
const logPane = (model: Model, view: View, columns: number, height: number): Array<Line> => {
  const entries = Array.filter(model.log, passes(view));
  const lines: Array<Line> = [];
  // Only as much of the log as fills the pane, from the newest back.
  const needed = height - 1 + view.scroll;
  for (let index = entries.length - 1; index >= 0 && lines.length < needed; index--) {
    const entry = entries[index];
    if (entry !== undefined) lines.unshift(...wrapped(entry, columns));
  }
  const maxScroll = Math.max(0, lines.length - (height - 1));
  view.scroll = Math.min(view.scroll, maxScroll);
  const end = lines.length - view.scroll;
  const shownLines = lines.slice(Math.max(0, end - (height - 1)), end);
  const filter: Line = view.editing
    ? [span(" filter: ", "dim"), span(`${view.filter}▏`, "bold")]
    : view.filter === ""
    ? []
    : [span(" filter: ", "dim"), span(view.filter, "bold")];
  const title = rule("Log", columns, [
    span(` · ${view.errorsOnly ? "errors and warnings" : "all"} · ${entries.length} ${entries.length === 1 ? "line" : "lines"}`, "dim"),
    ...filter,
    ...(view.scroll > 0 ? [span(` · ${view.scroll} newer below (End)`, "yellow")] : []),
  ]);
  if (entries.length === 0) shownLines.push([span(view.filter === "" && !view.errorsOnly ? "   Nothing logged yet." : "   No line matches.", "dim")]);
  return [title, ...shownLines];
};

/** The header: what runs and where players join. */
const header = (model: Model, columns: number, now: number, rows: number): Array<Line> => {
  const name = Option.match(model.session, { onNone: () => "", onSome: (session) => session.project });
  const network = Option.flatMap(model.session, (session) => Option.fromUndefinedOr(session.network));
  const state: Line = Option.isSome(model.ended)
    ? [span(" stopped ", "red", "bold", "inverse")]
    : model.stopping
    ? [span(" stopping… ", "yellow", "inverse")]
    : [];
  const left: Line = [
    span(" mk dev ", "bold", "inverse"),
    span(` ${name}`, "bold", "inverse"),
    ...(Option.isSome(network) ? [span(`  network ${network.value}`, "inverse")] : []),
    ...(Option.isSome(model.session) ? [span(`  ${model.players} ${model.players === 1 ? "player" : "players"} online`, "inverse")] : []),
  ];
  const right: Line = [...state, span(` ${clock(now)} `, "inverse")];
  const gap = columns - columnsOf(plainText(left)) - columnsOf(plainText(right));
  const bar: Line = gap >= 1 ? [...left, span(String.repeat(" ", gap), "inverse"), ...right] : fit([...left, span(" ", "inverse")], columns, ["inverse"]);
  const lines: Array<Line> = [bar];
  const session = Option.getOrUndefined(model.session);
  const joins = session?.joins;
  const fallback = session?.servers[0];
  if (joins !== undefined) {
    lines.push([span(" Join ", "bold"), span(joins, "cyan", "bold"), span("  y copies it · c starts a client that joins", "dim")]);
  } else if (fallback !== undefined) {
    lines.push([span(" Join ", "bold"), span(fallback.address, "cyan", "bold"), span(`  the ${fallback.name} (${fallback.command}) · y copies it`, "dim")]);
  } else {
    lines.push([span(" Starting the session…", "dim")]);
  }
  if (Option.isSome(model.ended)) lines.push([span(` The session stopped: ${model.ended.value}`, "red", "bold")]);
  else if (session?.api !== undefined && rows >= 24) lines.push([span(` API ${session.api} · ${session.root}`, "dim")]);
  return lines;
};

/** The keys, or a notice in their place for a few seconds. */
const footer = (model: Model, view: View, columns: number, now: number): Line => {
  if (model.stopping) return [span(" Stopping what mk dev started… Ctrl-C again forces", "yellow", "bold")];
  if (Option.isSome(view.notice) && view.notice.value.until > now) return [span(` ${view.notice.value.text}`, "bold")];
  if (view.editing) return [span(" type to filter · ", "dim"), span("Enter", "inverse"), span(" keep · ", "dim"), span("Esc", "inverse"), span(" clear", "dim")];
  // Each key with what it does, the least needed last: where the terminal is too narrow for all, those go first.
  const keys: ReadonlyArray<readonly [key: string, label: string]> = [
    ["q", "quit"],
    ["c", "client"],
    ["d", "deploy"],
    ["l", view.logs ? "hide log" : "show log"],
    ["/", "filter"],
    ["y", "copy"],
    ["t", "devtools"],
    ["o", "docs"],
    ["e", view.errorsOnly ? "all lines" : "errors"],
    ["↑↓", "scroll"],
  ];
  const line = (shown: ReadonlyArray<readonly [string, string]>): Line =>
    Array.flatMap(shown, ([key, label]) => [span(` ${key} `, "inverse"), span(` ${label}  `)]);
  for (let count = keys.length; count > 1; count--) {
    // In the order a person reads them: what starts things, the view, then quitting.
    const shown = Array.take(keys, count);
    const ordered = [...Array.drop(shown, 1), ...Array.take(shown, 1)];
    const candidate = line(ordered);
    if (columnsOf(plainText(candidate)) <= columns) return candidate;
  }
  return line(Array.take(keys, 1));
};

/** The smallest terminal the dashboard draws in. */
export const minimum = { columns: 40, rows: 10 };

/** The frame for a terminal of `size`, one line per row, each exactly as wide as the terminal. */
export const frame = ({ model, view, size, now }: {
  readonly model: Model;
  readonly view: View;
  readonly size: { readonly columns: number; readonly rows: number };
  readonly now: number;
}): Array<Line> => {
  const { columns, rows } = size;
  if (columns < minimum.columns || rows < minimum.rows) {
    const lines: Array<Line> = [
      [span(cut(`mk dev: the terminal is ${columns}x${rows};`, columns), "bold")],
      [span(cut(`it needs ${minimum.columns}x${minimum.rows}.`, columns))],
      [span(cut("q quits.", columns), "dim")],
    ];
    return Array.map(Array.makeBy(rows, (index) => lines[index] ?? []), (line) => fit(line, columns));
  }
  const top = header(model, columns, now, rows);
  const servers = serverRows(model, columns, now);
  const bundles = bundleRows(model, columns, now);
  const bottom = footer(model, view, columns, now);
  const serversSection: Array<Line> = [rule("Servers", columns), ...servers];
  const bundlesSection: Array<Line> = bundles.length === 0 ? [] : [rule("Bundles", columns), ...bundles];
  let body: Array<Line>;
  const room = rows - top.length - 1;
  if (view.logs) {
    // The log gets what is left, at least 4 rows: the bundles go first, then servers beyond the first few.
    const withBundles = serversSection.length + bundlesSection.length;
    const panels = room - withBundles >= 5 ? [...serversSection, ...bundlesSection] : serversSection.slice(0, Math.max(2, room - 5));
    body = [...panels, ...logPane(model, view, columns, room - panels.length)];
  } else {
    body = [...serversSection, ...bundlesSection].slice(0, room);
  }
  const lines = [...top, ...body];
  while (lines.length < rows - 1) lines.push([]);
  lines.length = rows - 1;
  lines.push(bottom);
  return Array.map(lines, (line, index) => (index === 0 ? fit(line, columns, ["inverse"]) : fit(line, columns)));
};

// The terminal.

/** What a key does besides changing the view. */
type Command = { readonly _tag: "Quit" } | { readonly _tag: "Copy" } | { readonly _tag: "Action"; readonly key: string } | { readonly _tag: "None" };

/** Applies a key to the view, and says what else it asks for. */
export const press = ({ view, input, actions, page }: {
  readonly view: View;
  readonly input: Terminal.UserInput;
  /** The keys of the actions. */
  readonly actions: ReadonlyArray<string>;
  /** How many lines a page scrolls. */
  readonly page: number;
}): Command => {
  const { key } = input;
  const char = Option.getOrElse(input.input, () => "");
  if (key.ctrl && (key.name === "c" || key.name === "d")) return { _tag: "Quit" };
  if (view.editing) {
    if (key.name === "return" || key.name === "enter") view.editing = false;
    else if (key.name === "escape") {
      view.editing = false;
      view.filter = "";
    } else if (key.name === "backspace") view.filter = String.slice(view.filter, 0, -1);
    else if (!key.ctrl && !key.meta && char.length === 1 && char >= " ") view.filter += char;
    view.scroll = 0;
    return { _tag: "None" };
  }
  switch (key.name === "" || key.name.length === 1 ? char : key.name) {
    case "q":
      return { _tag: "Quit" };
    case "/":
      view.editing = true;
      view.logs = true;
      return { _tag: "None" };
    case "e":
      view.errorsOnly = !view.errorsOnly;
      view.scroll = 0;
      return { _tag: "None" };
    case "l":
      view.logs = !view.logs;
      return { _tag: "None" };
    case "y":
      return { _tag: "Copy" };
    case "escape":
      view.filter = "";
      view.errorsOnly = false;
      view.scroll = 0;
      return { _tag: "None" };
    case "up":
    case "k":
      view.scroll += 1;
      return { _tag: "None" };
    case "down":
    case "j":
      view.scroll = Math.max(0, view.scroll - 1);
      return { _tag: "None" };
    case "pageup":
      view.scroll += page;
      return { _tag: "None" };
    case "pagedown":
      view.scroll = Math.max(0, view.scroll - page);
      return { _tag: "None" };
    case "home":
    case "g":
      view.scroll = Number.MAX_SAFE_INTEGER;
      return { _tag: "None" };
    case "end":
    case "G":
      view.scroll = 0;
      return { _tag: "None" };
    default:
      return Array.contains(actions, char) ? { _tag: "Action", key: char } : { _tag: "None" };
  }
};

/** Something a key starts: its events go to the dashboard, until they end or the dashboard closes. */
/**
 * How a view stops the session: `request` asks it to stop all it started, each part telling as it goes, and the
 * stream ends once it has; `force` (a second Ctrl-C) kills the servers it started at once and says what that may lose.
 */
export interface Stopping<R> {
  readonly request: Effect.Effect<void>;
  readonly force: Effect.Effect<string, never, R>;
}

/** What a view shows the moment the session is asked to stop. */
export const stoppingLine = "Stopping… (press Ctrl-C again to force)";

export interface Action<R> {
  readonly key: string;
  /** What the notice says when it starts. */
  readonly starting: string;
  readonly run: (session: Option.Option<Session>) => Stream.Stream<DevEvent, never, R>;
}

const write = (text: string) => Effect.sync(() => void process.stdout.write(text));

// The alternate screen, without the cursor or line wrap; and back.
const enter = "\u001b[?1049h\u001b[?25l\u001b[?7l\u001b[2J";
const leave = "\u001b[0m\u001b[?7h\u001b[?25h\u001b[?1049l";

/** The frame as one write: in a synchronized update, each row from its start, the rest of it cleared. */
const screen = (lines: ReadonlyArray<Line>, color: boolean) =>
  `\u001b[?2026h\u001b[H${Array.join(Array.map(lines, (line) => `${paint(line, color)}\u001b[0m\u001b[K`), "\r\n")}\u001b[?2026l`;

/** Puts `text` on the clipboard of a terminal that takes OSC 52 (`copied` covers the others). */
const copy = (text: string) =>
  write(`\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`);

/**
 * Shows the dashboard of the session `events` until `q` or Ctrl-C, then stops the session (its scope closes, which
 * stops what it started) and gives the terminal back. A session that fails stays on screen, its error in red, until
 * `q`; then the failure is this effect's. `copied` puts text on the system clipboard. It returns what stopping told (that
 * it stops, each part that stopped, a forced stop), for the screen it gives back.
 */
export const run = Effect.fn("dashboard")(function* <E, R, R2>(
  events: Stream.Stream<DevEvent, E, R>,
  options: {
    readonly color: boolean;
    readonly actions: ReadonlyArray<Action<R2>>;
    readonly copied: (text: string) => Effect.Effect<void, never, R2>;
    readonly stopping: Stopping<R2>;
  },
) {
  const model = new Model();
  const view = new View();
  const terminal = yield* BunTerminal.make(() => false);
  const size = { columns: yield* terminal.columns, rows: yield* terminal.rows };
  const dirty = yield* Queue.sliding<void>(1);
  const changed = Effect.asVoid(Queue.offer(dirty, undefined));
  const now = Clock.currentTimeMillis;

  yield* Effect.acquireRelease(write(enter), () => write(leave));
  // Also when mk exits without closing this scope: a third Ctrl-C, a crash.
  yield* givesBackOnExit(leave);

  const draw = Effect.gen(function* () {
    const at = yield* now;
    yield* write(screen(frame({ model, view, size, now: at }), options.color));
  });
  const render = Effect.forever(Effect.gen(function* () {
    yield* Queue.take(dirty);
    yield* draw;
    // At most about 30 frames a second, however fast the log runs.
    yield* Effect.sleep("33 millis");
  }));
  const resize = Effect.gen(function* () {
    const sizes = yield* terminal.size;
    return yield* Effect.forever(Effect.gen(function* () {
      const next = yield* Queue.take(sizes);
      size.columns = next.columns;
      size.rows = next.rows;
      yield* changed;
    }));
  });
  // The clock and the "ago"s move, and a notice goes.
  const tick = Effect.forever(Effect.andThen(Effect.sleep("1 second"), changed));

  // A failure of drawing or reading keys ends the dashboard as `q` does: the session stops, the terminal comes back.
  const crashed = yield* Deferred.make<never>();
  const guarded = <A, E2, R3>(loop: Effect.Effect<A, E2, R3>) =>
    Effect.forkScoped(loop.pipe(
      Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.die(crashed, Cause.squash(cause)))),
    ));
  yield* guarded(render);
  yield* guarded(resize);
  yield* guarded(tick);

  const told: Array<DevEvent> = [];
  const tell = (severity: Log["level"], text: string) => told.push({ _tag: "Log", source: "dev", level: severity, text });
  const ended = yield* Ref.make(Option.none<Exit.Exit<void, E>>());
  const finished = yield* Deferred.make<void>();
  const session = yield* Effect.forkScoped(Stream.runForEach(events, (event) =>
    Effect.flatMap(now, (at) => Effect.andThen(Effect.sync(() => {
      if (model.stopping && stopLine(event)) told.push(event);
      model.apply(event, at);
    }), changed))
  ).pipe(Effect.onExit((exit) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(finished, undefined);
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
      yield* Ref.set(ended, Option.some(exit));
      // Stopped as asked: nothing to tell.
      if (model.stopping && Exit.isSuccess(exit)) return;
      const error = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause);
      const why = error === undefined ? "it ended" : error instanceof Error ? error.message : globalThis.String(error);
      const at = yield* now;
      model.ended = Option.some(why);
      model.record("error", `The session stopped: ${why}. q quits.`, at);
      yield* changed;
    })
  )));

  const running = new Set<string>();
  const start = (action: Action<R2>) =>
    Effect.gen(function* () {
      const at = yield* now;
      if (running.has(action.key)) return view.tell(`${action.key}: still running, its lines are in the log`, at);
      running.add(action.key);
      view.tell(action.starting, at);
      yield* Effect.forkScoped(Stream.runForEach(action.run(model.session), (event) =>
        Effect.flatMap(now, (at) => Effect.andThen(Effect.sync(() => model.apply(event, at)), changed))
      ).pipe(Effect.ensuring(Effect.sync(() => running.delete(action.key)))));
    });

  const keys = yield* terminal.readInput;
  const input = Effect.gen(function* () {
    while (true) {
      const next = yield* Effect.result(Queue.take(keys));
      // Input ended (stdin closed): as good as q.
      if (next._tag === "Failure") return;
      const command = press({ view, input: next.success, actions: Array.map(options.actions, (action) => action.key), page: Math.max(1, size.rows - 10) });
      const at = yield* now;
      if (command._tag === "Quit") return;
      if (command._tag === "Copy") {
        const session = Option.getOrUndefined(model.session);
        const address = session?.joins ?? session?.servers[0]?.address;
        if (address === undefined) view.tell("Nothing to copy yet: the session is still starting", at);
        else {
          yield* copy(address);
          yield* options.copied(address);
          view.tell(`Copied ${address}: paste it into Multiplayer → Direct Connection`, at);
        }
      }
      if (command._tag === "Action") {
        const action = Array.findFirst(options.actions, (candidate) => candidate.key === command.key);
        if (Option.isSome(action)) yield* start(action.value);
      }
      yield* changed;
    }
  });

  yield* draw;
  yield* Effect.raceFirst(input, Deferred.await(crashed));
  if (!(yield* Deferred.isDone(finished))) {
    model.stopping = true;
    const asked = yield* now;
    model.record("warn", stoppingLine, asked);
    tell("warn", stoppingLine);
    yield* changed;
    yield* options.stopping.request;
    // The session stops on its own, its parts telling in the log as they do; Ctrl-C or q again forces it.
    const stopKey = Effect.gen(function* () {
      while (true) {
        const next = yield* Effect.result(Queue.take(keys));
        if (next._tag === "Failure") return yield* Effect.never;
        const { key } = next.success;
        const char = Option.getOrElse(next.success.input, () => "");
        if ((key.ctrl && (key.name === "c" || key.name === "d")) || char === "q") return;
      }
    });
    const again = Effect.gen(function* () {
      yield* stopKey;
      // A third one ends mk at once, whatever the forced stop still waits for.
      yield* Effect.forkScoped(Effect.andThen(stopKey, exitNow(130)));
      const why = yield* options.stopping.force;
      const forced = yield* now;
      model.record("warn", why, forced);
      tell("warn", why);
      yield* changed;
      yield* draw;
      yield* Fiber.interrupt(session);
    });
    yield* Effect.raceFirst(again, Deferred.await(finished));
    yield* draw;
    tell("info", "Stopped what mk dev started.");
  }
  const exit = yield* Ref.get(ended);
  if (Option.isSome(exit) && Exit.isFailure(exit.value)) return yield* Effect.failCause(exit.value.cause);
  return told;
}, Effect.scoped);
