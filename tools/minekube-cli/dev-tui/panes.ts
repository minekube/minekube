/**
 * The panes of the full-screen view as rows of text, each exactly as wide as its pane: pure functions of the Model and
 * the screen's geometry, so the view only places them and a test reads them without a terminal.
 */
import { Array, DateTime, Option, String } from "effect";
import { load, revision } from "../dev-events.ts";
import { keys as allKeys, type Key } from "../dev-session.ts";
import { type Entry, isLatest, joinOf, next, players, runningClients, shown, type Shown, type Step } from "../dev-state.ts";
import type { Model } from "./model.ts";
import { type DiffLine, diffLines, firstTarget, setupOptions, withTarget } from "../deploy-setup.ts";
import { cut, fit, fitBar, pad, plain, type Row, type Span, spaces, tone, width, wrap, wrapSpans } from "./text.ts";

const dim = tone("dim");

/** What a pane is drawn from: the Model, and how many columns it has. */
export interface Pane {
  readonly model: Model;
  readonly columns: number;
}

// The geometry of the screen.

/** How the screen is cut up, from its size. */
export type Layout = "TooSmall" | "Wide" | "Narrow" | "Small";

export const minimum = { columns: 40, rows: 10 };

export const layoutOf = ({ columns, rows }: { readonly columns: number; readonly rows: number }): Layout => {
  if (columns < minimum.columns || rows < minimum.rows) return "TooSmall";
  if (columns >= 100 && rows >= 26) return "Wide";
  if (columns >= 60 && rows >= 16) return "Narrow";
  return "Small";
};

/** A pane's place: its first column and row on the screen, and the columns and rows inside it. */
export interface Place {
  readonly left: number;
  readonly top: number;
  readonly columns: number;
  readonly rows: number;
}

/**
 * Where everything goes. The rows of a boxed pane are inside its border and a column of padding on each side. The log
 * is the tab row, the lines (`log`), and the row that says what it follows.
 */
export interface Geometry {
  readonly layout: Layout;
  /** The Status pane's width, on a wide screen; 0 where it shows as a strip. */
  readonly side: number;
  /** The rows of the Next pane, and its inside; no rows where it is left out. */
  readonly next: Place;
  readonly steps: ReadonlyArray<Row>;
  /** The Log pane's box, its border included. */
  readonly logBox: Place;
  readonly tabs: Place;
  readonly log: Place;
  readonly boxed: boolean;
}

/** The rows of the screen above the panes (the header and the join row) and under them (the console, the keys). */
const chrome = (model: Model) => 3 + (model.console === null ? 0 : 1);

export const geometry = (model: Model): Geometry => {
  const { columns, rows } = model;
  const layout = layoutOf(model);
  const body = Math.max(0, rows - chrome(model));
  const none: Place = { left: 0, top: 0, columns: 0, rows: 0 };
  if (layout === "Wide") {
    const side = Math.min(50, Math.max(40, Math.floor(columns * 0.32)));
    const inner = columns - side - 4;
    const steps = nextRows({ model, columns: inner }).slice(0, 5);
    const nextBox = steps.length + 2;
    const logBox = { left: side, top: 2 + nextBox, columns: columns - side, rows: body - nextBox };
    return {
      layout,
      side,
      next: { left: side + 2, top: 3, columns: inner, rows: steps.length },
      steps,
      logBox,
      tabs: { left: side + 2, top: logBox.top + 1, columns: inner, rows: 1 },
      log: { left: side + 2, top: logBox.top + 2, columns: inner, rows: Math.max(1, logBox.rows - 4) },
      boxed: true,
    };
  }
  if (layout === "Narrow") {
    const inner = columns - 4;
    const steps = nextRows({ model, columns: inner }).slice(0, rows >= 24 ? 4 : rows >= 20 ? 3 : 2);
    const nextBox = steps.length + 2;
    const logBox = { left: 0, top: 3 + nextBox, columns, rows: body - 1 - nextBox };
    return {
      layout,
      side: 0,
      next: { left: 2, top: 4, columns: inner, rows: steps.length },
      steps,
      logBox,
      tabs: { left: 2, top: logBox.top + 1, columns: inner, rows: 1 },
      log: { left: 2, top: logBox.top + 2, columns: inner, rows: Math.max(1, logBox.rows - 4) },
      boxed: true,
    };
  }
  const inner = columns - 2;
  return {
    layout,
    side: 0,
    next: none,
    steps: [],
    logBox: { left: 0, top: 3, columns, rows: body - 1 },
    tabs: { left: 1, top: 3, columns: inner, rows: 1 },
    log: { left: 1, top: 4, columns: inner, rows: Math.max(1, body - 3) },
    boxed: false,
  };
};

// The header and the join address.

/** A time of day in `zone`, as the clock on the wall there shows it. */
export const clock = ({ at, zone }: { readonly at: number; readonly zone: string }) =>
  DateTime.format(DateTime.makeZonedUnsafe(at, { timeZone: zone }), { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** How long ago `at` was, roughly. */
const ago = (at: number, now: number) => {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
};

const marks: { readonly [S in Shown]: { readonly mark: string; readonly tone: "good" | "warn" | "info" | "bad" | "dim" } } = {
  ready: { mark: "●", tone: "good" },
  starting: { mark: "◐", tone: "warn" },
  sleeping: { mark: "○", tone: "info" },
  stopping: { mark: "◑", tone: "warn" },
  failed: { mark: "✗", tone: "bad" },
  off: { mark: "○", tone: "dim" },
};

/** The bar across the top: the project and its network, whether it stops, the players on, and the time. */
export const header = ({ model, columns }: Pane): Row => {
  const session = model.dev.session;
  const online = players(model.dev);
  const state = model.ended !== null ? "stopped" : model.stopping !== "no" ? "stopping…" : "";
  const left: Row = [
    { text: " mk dev", tone: "bar", bold: true, bar: true },
    { text: session === null ? "" : `  ${session.project}`, tone: "bar", bold: true, bar: true },
    { text: session?.network === undefined ? "" : ` · ${session.network}`, tone: "bar", bar: true },
  ];
  const right: Row = [
    { text: state === "" ? "" : `${state}   `, tone: model.ended !== null ? "bad" : "warn", bold: true, bar: true },
    { text: session === null ? "" : `${online} ${online === 1 ? "player" : "players"}   `, tone: "bar", bar: true },
    { text: `${clock({ at: model.now, zone: model.zone })} `, tone: "bar", bar: true },
  ];
  const gap = columns - width(plain(left)) - width(plain(right));
  return gap >= 1 ? fitBar([...left, { text: spaces(gap), tone: "bar", bar: true }, ...right], columns) : fitBar(left, columns);
};

/** The row of where players join, and the keys for it. */
export const joinRow = ({ model, columns }: Pane): Row => {
  const join = joinOf(model.dev);
  if (Option.isNone(join)) return fit([{ text: " Join  ", tone: "dim", bold: true }, dim("starting…")], columns);
  const keys: Row = [{ text: "y", tone: "key", bold: true }, dim(" copy   "), { text: "c", tone: "key", bold: true }, dim(" a client ")];
  const address: Row = [{ text: " Join  ", bold: true }, { text: join.value, tone: "accent", bold: true }];
  const gap = columns - width(plain(address)) - width(plain(keys));
  return gap >= 2 ? [...address, { text: spaces(gap) }, ...keys] : fit(address, columns);
};

// The status of each part.

const heading = (text: string, columns: number): Row => fit([{ text, tone: "dim", bold: true }], columns);

const urlOf = (url: string) => String.replace(url, /^https?:\/\//u, "");

/** A part's row (its mark, name and what it is now) and a dimmer row under it where there is more to say. */
const part = ({ columns, names, state, name, detail, under }: {
  readonly columns: number;
  /** The columns of the names. */
  readonly names: number;
  readonly state: Shown;
  readonly name: string;
  readonly detail: Row;
  readonly under: Row;
}): ReadonlyArray<Row> => {
  const look = marks[state];
  const first = fit([{ text: `${look.mark} `, tone: look.tone }, { text: pad(cut(name, names - 1), names), bold: true }, ...detail], columns);
  return under.length === 0 ? [first] : [first, fit([{ text: spaces(2 + names) }, ...under], columns)];
};


/** The Status pane: the build, the servers, the services and the client, each part with its state. */
export const status = ({ model, columns }: Pane): ReadonlyArray<Row> => {
  const { dev } = model;
  const session = dev.session;
  // As wide as the longest name and a space, so every part's state starts in one column.
  const named = [...Array.map(dev.bundles, (bundle) => bundle.name), ...(session?.instances ?? []), ...Array.map(session?.servers ?? [], (server) => server.name), "devtools", ...runningClients(dev)];
  const names = Math.min(16, Math.max(10, ...Array.map(named, (name) => width(name) + 2)));
  /** The columns after a part's mark and name. */
  const room = columns - 2 - names;
  const rows: Array<Row> = [heading("Build", columns)];
  if (dev.bundles.length === 0) rows.push(fit([{ text: "◐ ", tone: "warn" }, dim("reading vite.config.ts…")], columns));
  for (const bundle of dev.bundles) {
    const outcome = bundle.outcome;
    if (outcome._tag === "Pending") rows.push(...part({ columns, names, state: "starting", name: bundle.name, detail: [tone("warn")("building…")], under: [dim(bundle.platform)] }));
    else if (outcome._tag === "Built") {
      const built = `${bundle.platform}, built ${clock({ at: bundle.at, zone: model.zone })}`;
      const took = `${built} in ${Math.round(outcome.duration)} ms`;
      rows.push(...part({
        columns,
        names,
        state: "ready",
        name: bundle.name,
        detail: [{ text: pad(revision(outcome.sha256), 10) }, dim(`${Math.max(1, Math.round(outcome.bytes / 1024))} KB`)],
        under: [dim(width(took) <= room ? took : built)],
      }));
    } else {
      rows.push(...part({
        columns,
        names,
        state: "failed",
        name: bundle.name,
        detail: [tone("bad")("build failed")],
        under: [dim(bundle.good === null ? "no build of it runs yet" : `servers keep ${revision(bundle.good)}`)],
      }));
    }
  }
  const instances = session?.instances ?? [];
  const servers = session?.servers ?? [];
  if (instances.length + servers.length > 0) rows.push(heading("Servers", columns));
  for (const name of instances) {
    const instance = dev.instances[name];
    if (instance === undefined) {
      rows.push(...part({ columns, names, state: "starting", name, detail: [tone("warn")("starting")], under: [] }));
      continue;
    }
    const state = shown(instance.status);
    const running = Array.head(instance.status.bundles);
    const under: Row = state === "sleeping"
      ? [dim("a login wakes it")]
      : state === "failed"
      ? [tone("bad")(instance.status.reason ?? "it failed")]
      : Option.match(running, {
        onNone: () => [],
        onSome: (sha256): Row => {
          const swapped = instance.swappedAt === null ? "" : `, swapped ${ago(instance.swappedAt, model.now)}`;
          const runs = `runs ${revision(sha256)} ✓`;
          return [
            dim(`runs ${revision(sha256)} `),
            isLatest({ state: dev, sha256 }) ? tone("good")("✓") : tone("warn")("↻"),
            dim(width(`${runs}${swapped}`) <= room ? swapped : ""),
          ];
        },
      });
    const word = state === "ready" ? "ready" : state === "sleeping" ? "sleeping" : state === "failed" ? "failed" : state === "stopping" ? "stopping" : "starting";
    rows.push(...part({ columns, names, state, name, detail: [{ text: pad(word, 12), tone: marks[state].tone }, { text: state === "ready" ? load(instance.status) : "" }], under }));
  }
  for (const server of servers) {
    const at = dev.servers[server.name];
    const up = at?.up === true;
    const starting = !up && at?.starting === true;
    rows.push(...part({
      columns,
      names,
      state: up ? "ready" : starting ? "starting" : "off",
      name: server.name,
      detail: [
        { text: pad(up ? "ready" : starting ? "starting" : "not running", 12), tone: up ? "good" : starting ? marks.starting.tone : "dim" },
        { text: up && at !== undefined ? load(at) : "" },
      ],
      under: [dim(up || starting ? server.address : `${server.command} starts it`)],
    }));
  }
  if (session !== null) {
    rows.push(heading("Services", columns));
    const api = session.urls?.api ?? session.api;
    rows.push(...part({ columns, names, state: api === undefined ? "off" : "ready", name: "api", detail: [dim(api === undefined ? "none" : urlOf(api))], under: [] }));
    rows.push(...part({ columns, names, state: session.joins === undefined ? "off" : "ready", name: "relay", detail: [dim(session.joins ?? "none")], under: [] }));
    if (session.urls !== undefined) {
      const devtools = urlOf(session.urls.devtools);
      rows.push(...part({ columns, names, state: "ready", name: "devtools", detail: [dim(width(devtools) <= room ? devtools : "t opens it")], under: [] }));
    }
  }
  rows.push(heading("Client", columns));
  const clients = runningClients(dev);
  if (clients.length === 0) rows.push(...part({ columns, names, state: "off", name: "none", detail: [dim("c starts one")], under: [] }));
  for (const name of clients) rows.push(...part({ columns, names, state: "ready", name, detail: [tone("good")("runs, joins on its own")], under: [dim("its log is under ←→")] }));
  return rows;
};

/** The parts in one row, for a screen without room for the Status pane: each part's mark and name. */
export const strip = ({ model, columns }: Pane): Row => {
  const { dev } = model;
  const parts: Array<Row> = [];
  for (const bundle of dev.bundles) {
    const state: Shown = bundle.outcome._tag === "Pending" ? "starting" : bundle.outcome._tag === "Built" ? "ready" : "failed";
    parts.push([{ text: `${marks[state].mark} `, tone: marks[state].tone }, { text: bundle.outcome._tag === "Built" ? `${bundle.name} ${revision(bundle.outcome.sha256)}` : bundle.name }]);
  }
  for (const name of dev.session?.instances ?? []) {
    const instance = dev.instances[name];
    const state = instance === undefined ? "starting" : shown(instance.status);
    parts.push([{ text: `${marks[state].mark} `, tone: marks[state].tone }, { text: instance === undefined || state !== "ready" ? name : `${name} ${load(instance.status)}` }]);
  }
  for (const server of dev.session?.servers ?? []) {
    const at = dev.servers[server.name];
    const state: Shown = at?.up === true ? "ready" : at?.starting === true ? "starting" : "off";
    parts.push([{ text: `${marks[state].mark} `, tone: marks[state].tone }, { text: server.name }]);
  }
  const client: Shown = runningClients(dev).length > 0 ? "ready" : "off";
  parts.push([{ text: `${marks[client].mark} `, tone: marks[client].tone }, { text: "client" }]);
  const row: Array<Span> = [{ text: " " }];
  for (const one of parts) {
    const gap: Row = row.length > 1 ? [{ text: "   " }] : [];
    if (width(plain([...row, ...gap, ...one])) > columns) break;
    row.push(...gap, ...one);
  }
  return fit(row, columns);
};

// What to do next.

const stepMarks: { readonly [T in Step["tone"]]: { readonly mark: string; readonly tone: "good" | "accent" | "bad" | "warn" } } = {
  done: { mark: "✓", tone: "good" },
  todo: { mark: "→", tone: "accent" },
  failed: { mark: "✗", tone: "bad" },
  waiting: { mark: "◐", tone: "warn" },
};

/** What to do now, each step wrapped under itself. */
export const nextRows = ({ model, columns }: Pane): ReadonlyArray<Row> =>
  Array.flatMap(next({ state: model.dev, entry: Option.fromNullishOr(model.entry) }), (step) => {
    const look = stepMarks[step.tone];
    const text: Row = Array.map(step.parts, (piece): Span => ({ text: piece.text, ...(piece.code === true ? { tone: "accent", bold: true } : step.tone === "failed" ? { tone: "bad" } : {}) }));
    return Array.map(wrapSpans([{ text: `${look.mark} `, tone: look.tone, bold: true }, ...text], { columns, indent: 2 }), fit(columns));
  });

// The log.

/** The log's tabs: all, the build, each server, then each other source that said something, in that order. */
export const tabsOf = (model: Model): ReadonlyArray<string> => {
  const session = model.dev.session;
  const first = ["all", "build", ...(session?.instances ?? []), ...((session?.servers.length ?? 0) > 0 ? ["server"] : [])];
  const seen = Array.dedupe(Array.map(model.dev.log, (entry) => entry.source));
  return [...first, ...Array.filter(seen, (source) => !Array.contains(first, source))];
};

/** Whether the log shows `entry`, with the tab, the errors-only switch and the text found. */
export const passes = (model: Model) => (entry: Entry) =>
  (model.tab === "all" ? !entry.quiet : entry.source === model.tab) &&
  (!model.errorsOnly || entry.level !== "info") &&
  (model.find === null || model.find.text === "" || String.includes(String.toLowerCase(model.find.text))(String.toLowerCase(entry.text)));

const tabLabel = (model: Model, tab: string) => {
  const errors = tab === "all" ? 0 : (model.dev.errors[tab] ?? 0);
  return { name: ` ${tab === "all" ? "All" : tab === "build" ? "Build" : tab}`, errors: errors > 0 ? ` ${errors}✗` : "" };
};

/** What the tab row says at its end: the keys, or that only errors show. */
const tabKeys = (model: Model) => (model.errorsOnly ? "errors only · ! all" : "←→");

/**
 * The tabs the row has room for, each with its label and width: from the first, or, where the one shown would not
 * fit, from as far right as keeps it in, so the tab shown is always there.
 */
const tabWindow = (model: Model, columns: number) => {
  const all = Array.map(tabsOf(model), (tab) => {
    const label = tabLabel(model, tab);
    return { tab, label, size: width(`${label.name}${label.errors} `) };
  });
  const room = columns - width(tabKeys(model)) - 1;
  const chosen = Option.getOrElse(Array.findFirstIndex(all, ({ tab }) => tab === model.tab), () => 0);
  const span = (from: number) => Array.reduce(all.slice(from, chosen + 1), 0, (sum, { size }) => sum + size);
  let first = 0;
  while (first < chosen && span(first) > room) first += 1;
  return all.slice(first);
};

/** The tab row: each tab, the one shown marked, with its errors. */
export const tabRow = ({ model, columns }: Pane): Row => {
  const row: Array<Span> = [];
  for (const { tab, label } of tabWindow(model, columns)) {
    const chosen = tab === model.tab;
    const piece: Row = [
      { text: label.name, tone: chosen ? "accent" : "dim", bold: chosen, underline: chosen },
      { text: label.errors, tone: "bad" },
      { text: " " },
    ];
    if (width(plain([...row, ...piece])) > columns) break;
    row.push(...piece);
  }
  const keys = tabKeys(model);
  const gap = columns - width(plain(row)) - width(keys);
  return gap >= 1 ? fit([...row, { text: spaces(gap) }, dim(keys)], columns) : fit(row, columns);
};

/** The tab at `column` of the tab row, `columns` wide, for a click. */
export const tabAt = ({ model, column, columns }: { readonly model: Model; readonly column: number; readonly columns: number }): Option.Option<string> => {
  let at = 0;
  for (const { tab, size } of tabWindow(model, columns)) {
    if (column >= at && column < at + size) return Option.some(tab);
    at += size;
  }
  return Option.none();
};

const levelMarks: { readonly [L in Entry["level"]]: Span } = {
  info: { text: "  " },
  warn: { text: "! ", tone: "warn", bold: true },
  error: { text: "✗ ", tone: "bad", bold: true },
};

/** An entry as rows `columns` wide: its time and source, then its text wrapped under itself. */
const entryRows = ({ entry, columns, withSource, zone }: { readonly entry: Entry; readonly columns: number; readonly withSource: boolean; readonly zone: string }): ReadonlyArray<Row> => {
  const stamp = columns >= 50;
  const lead = (stamp ? 9 : 0) + (withSource ? 8 : 0);
  const room = Math.max(10, columns - lead - 2);
  const shade = entry.level === "error" ? "bad" : entry.level === "warn" ? "warn" : undefined;
  return Array.map(wrap(entry.text, room), (piece, index) =>
    fit([
      ...(stamp ? [dim(index === 0 ? `${clock({ at: entry.at, zone })} ` : spaces(9))] : []),
      ...(withSource ? [tone("info")(index === 0 ? pad(entry.source, 7) : spaces(7)), { text: " " }] : []),
      index === 0 ? levelMarks[entry.level] : { text: "  " },
      shade === undefined ? { text: piece } : { text: piece, tone: shade },
    ], columns)
  );
};

/** How many rows `entry` takes in a log `columns` wide. */
export const rowsOf = ({ model, entry, columns }: { readonly model: Model; readonly entry: Entry; readonly columns: number }) =>
  entryRows({ entry, columns, withSource: model.tab === "all" && columns >= 50, zone: model.zone }).length;

/**
 * The rows of the log that fill `rows`, the newest at the bottom unless scrolled, and how far it is scrolled: only the
 * entries that fill the pane are wrapped, however long the log is.
 */
export const logRows = ({ model, columns, rows }: Pane & { readonly rows: number }): { readonly rows: ReadonlyArray<Row>; readonly scroll: number } => {
  const withSource = model.tab === "all" && columns >= 50;
  const shownRows: Array<Row> = [];
  /** Whether each row is the first of its entry. */
  const heads: Array<boolean> = [];
  const needed = rows + Math.max(0, model.scroll);
  for (let index = model.dev.log.length - 1; index >= 0 && shownRows.length < needed; index--) {
    const entry = model.dev.log[index];
    if (entry === undefined || !passes(model)(entry)) continue;
    const added = entryRows({ entry, columns, withSource, zone: model.zone });
    shownRows.unshift(...added);
    heads.unshift(...Array.map(added, (_, at) => at === 0));
  }
  const scroll = Math.min(Math.max(0, model.scroll), Math.max(0, shownRows.length - rows));
  const end = shownRows.length - scroll;
  const start = Math.max(0, end - rows);
  // An entry cut at the top shows none of its rows: blank rows in their place, so the rest stays where it was.
  let cut = start;
  while (cut < end && heads[cut] === false) cut++;
  const visible = [...Array.map(shownRows.slice(start, cut), (): Row => fit([], columns)), ...shownRows.slice(cut, end)];
  if (visible.length > 0) return { rows: visible, scroll };
  const empty = model.find !== null || model.errorsOnly ? "No line matches." : model.tab === "all" ? "Nothing logged yet." : `${model.tab} said nothing yet.`;
  return { rows: [fit([dim(empty)], columns)], scroll };
};

/** The row under the log: what it is filtered by, and whether it follows the newest line. */
export const logStatus = ({ model, columns, scroll }: Pane & { readonly scroll: number }): Row => {
  const finding: Row = model.find === null
    ? []
    : [dim("find "), { text: model.find.typing ? `${model.find.text}▏` : model.find.text, tone: "accent", bold: true }, dim(model.find.typing ? "   Enter keeps · Esc clears" : "   f changes · Esc clears")];
  const where: Row = scroll > 0 ? [tone("warn")(`↓ scrolled ${scroll} rows · End follows`)] : [dim("following")];
  const gap = columns - width(plain(finding)) - width(plain(where));
  return gap >= 1 ? fit([...finding, { text: spaces(gap) }, ...where], columns) : fit(finding.length > 0 ? finding : where, columns);
};

// The console and the keys.

/** The console's command line: the server it goes to, what is typed, and its keys where there is room. */
export const consoleRow = ({ model, columns }: Pane): Row => {
  if (model.console === null) return fit([], columns);
  const prompt = ` ${model.console.target} › `;
  const hint = "Tab server · ↑ history · Enter send · Esc close ";
  const room = columns - width(prompt) - 1;
  const typed = width(model.console.text) <= room ? model.console.text : `…${String.slice(model.console.text.length - room + 1)(model.console.text)}`;
  const row: Row = [{ text: prompt, tone: "accent", bold: true }, { text: typed }, { text: "▏", tone: "accent" }];
  const gap = columns - width(plain(row)) - width(hint);
  return gap >= 2 ? [...row, { text: spaces(gap) }, dim(hint)] : fit(row, columns);
};

/** A key and its word, as the footer shows them. */
const keyChip = (key: Key): Row => [{ text: ` ${key.key}`, tone: "key", bold: true }, dim(` ${key.label} `)];

/** The keys, those it can do without dropped first where the screen is narrow; or what the view says now. */
export const footer = ({ model, columns }: Pane): Row => {
  if (model.ended !== null) return fit([{ text: " The session stopped: ", tone: "bad", bold: true }, { text: model.ended }, dim("   x quits")], columns);
  if (model.stopping === "asked") return fit([{ text: " Stopping what mk dev started… ", tone: "warn", bold: true }, dim("Ctrl-C again forces")], columns);
  if (model.stopping === "forced") return fit([{ text: " Forcing the stop… ", tone: "warn", bold: true }, dim("Ctrl-C again ends mk at once")], columns);
  if (model.notice !== null && model.notice.until > model.now) return fit([{ text: ` ${model.notice.text}`, ...(model.notice.bad ? { tone: "bad" as const } : {}) }], columns);
  for (let drop = 0; drop <= 12; drop++) {
    const row = Array.flatMap(Array.filter(allKeys, (key) => key.keep >= drop), keyChip);
    if (width(plain(row)) <= columns) return fit(row, columns);
  }
  return fit(Array.flatMap(Array.filter(allKeys, (key) => key.keep >= 11), keyChip), columns);
};

// Dialogs.

/** The palette's commands that match `query`, by key, word, title or command. */
export const commandsMatching = (query: string): ReadonlyArray<Key> => {
  const needle = String.toLowerCase(String.trim(query));
  return Array.filter(allKeys, (key) => needle === "" || Array.some([key.key, key.label, key.title, key.command ?? ""], (text) => String.includes(needle)(String.toLowerCase(text))));
};

/** A list's row, chosen or not: its text, and dimmer text at its end. */
const listRow = ({ text, after, chosen, columns }: { readonly text: string; readonly after: string; readonly chosen: boolean; readonly columns: number }): Row => {
  const left = cut(text, Math.max(0, columns - width(after) - 1));
  const row: Row = [
    { text: left, ...(chosen ? { tone: "bar" as const, bold: true, bar: true } : {}) },
    { text: spaces(columns - width(left) - width(after)), ...(chosen ? { tone: "bar" as const, bar: true } : {}) },
    { text: after, tone: chosen ? "bar" : "dim", ...(chosen ? { bar: true } : {}) },
  ];
  return fit(row, columns);
};

export const paletteRows = ({ query, index, columns, most }: { readonly query: string; readonly index: number; readonly columns: number; readonly most: number }): ReadonlyArray<Row> => {
  const found = commandsMatching(query);
  const chosen = Math.min(index, found.length - 1);
  const first = Math.max(0, Math.min(chosen - most + 1, found.length - most));
  const rows: Array<Row> = [fit([{ text: "› ", tone: "accent", bold: true }, { text: query }, { text: "▏", tone: "accent" }], columns), fit([], columns)];
  for (const [at, key] of found.slice(first, first + most).entries()) {
    rows.push(listRow({ text: ` ${pad(key.key, 3)}${key.title}`, after: key.command === undefined ? "" : `${key.command} `, chosen: first + at === chosen, columns }));
  }
  if (found.length === 0) rows.push(fit([dim(" No command matches.")], columns));
  rows.push(fit([], columns), fit([dim("Enter runs · ↑↓ choose · Esc closes")], columns));
  return rows;
};

export const deployRows = ({ model, columns }: Pane): ReadonlyArray<Row> => {
  const dialog = model.dialog;
  if (dialog === null || (dialog._tag !== "Deploy" && dialog._tag !== "Planning")) return [];
  if (dialog._tag === "Planning") return [fit([dim("Reading the project's target…")], columns), fit([], columns), fit([dim("Esc closes")], columns)];
  const { plan } = dialog;
  const dirty = String.endsWith("-dirty")(plan.commit);
  const field = (name: string, value: Row): ReadonlyArray<Row> =>
    Array.map(wrapSpans([dim(pad(name, 9)), ...value], { columns, indent: 9 }), fit(columns));
  return [
    ...field("target", [{ text: plan.where, tone: "accent", bold: true }]),
    ...field("API", [{ text: urlOf(plan.api) }]),
    ...field("commit", [{ text: plan.commit, ...(dirty ? { tone: "warn" as const } : {}) }, dim(dirty ? "  uncommitted changes go too" : "")]),
    ...field("bundles", [{ text: plan.bundles.length === 0 ? "none to upload" : Array.join(plan.bundles, ", ") }]),
    ...(plan.leaving.length === 0 ? [] : [
      fit([], columns),
      ...Array.flatMap(plan.leaving, (line, at) => Array.map(wrap(at === 0 ? line : `  ${line}`, columns), (part) => fit([{ text: part, tone: "warn" }], columns))),
    ]),
    fit([], columns),
    ...Array.map(wrap("It leaves this machine: the network's players get it as their servers swap it in.", columns), (line) => fit([dim(line)], columns)),
    fit([], columns),
    fit([{ text: "Enter", tone: "key", bold: true }, dim(plan.leaving.length === 0 ? " deploys · " : " deploys, and takes them off · "), { text: "Esc", tone: "key", bold: true }, dim(" cancels")], columns),
  ];
};

/** Lines of text wrapped to `columns`, each a row in `tone`. */
const paragraph = (text: string, columns: number, look: Omit<Span, "text"> = {}): ReadonlyArray<Row> =>
  Array.map(wrap(text, columns), (line) => fit([{ text: line, ...look }], columns));

/** A key and what it does, for a dialog's last row. */
const keyHint = (pairs: ReadonlyArray<readonly [key: string, does: string]>, columns: number): Row =>
  fit(Array.flatMap(pairs, ([key, does], at) => [...(at === 0 ? [] : [dim(" · ")]), { text: key, tone: "key" as const, bold: true }, dim(` ${does}`)]), columns);

const diffLooks: { readonly [M in DiffLine["mark"]]: Omit<Span, "text"> } = {
  " ": { tone: "dim" },
  "-": { tone: "bad" },
  "+": { tone: "good" },
  "…": { tone: "dim" },
};

/**
 * Why `d` cannot deploy yet, and the fix: what a target is, the networks to deploy to (the account's, or one to
 * create), and the change to `vite.config.ts` as a diff, before Enter writes it and deploys.
 */
export const setupRows = ({ model, columns, room }: Pane & { readonly room: number }): ReadonlyArray<Row> => {
  const dialog = model.dialog;
  if (dialog === null || dialog._tag !== "Setup") return [];
  const { setup } = dialog;
  const options = setupOptions(setup);
  const at = urlOf(setup.api);
  const [title, about] = setup.why === "noTarget"
    ? [
      "vite.config.ts has no target, so d has nowhere to deploy yet.",
      `A target is a named destination: a network and which of its servers get the bundles, like Wrangler's environments. ${setup.target} is just a name: add staging next to it later, or one target per group of servers with bundles of their own.`,
    ]
    : setup.why === "noNetwork"
    ? [`Target ${setup.target} deploys to ${setup.network ?? "a network"}, which does not exist at ${at}.`, "A network is where your servers run and players join. Create it, and it is yours."]
    : setup.why === "notYours"
    ? [setup.reason ?? `${setup.network ?? "The target's network"} is not yours.`, `Name one of your networks in target ${setup.target}, or ask the network's owner to invite you.`]
    : [`mk is not logged in at ${at}, so it cannot list or create your networks.`, "Run mk login in another terminal, then press d again."];
  const index = Math.min(dialog.index, Math.max(0, options.length - 1));
  const picked = options[index];
  const written = picked === undefined || setup.why !== "noTarget"
    ? Option.none<Option.Option<string>>()
    : Option.some(withTarget({ source: setup.source, target: { name: setup.target, network: picked.network, selector: firstTarget.selector } }));
  const keys: ReadonlyArray<readonly [string, string]> = [
    ...(picked === undefined ? [] : [["Enter", setup.why === "noTarget" ? "writes it and deploys" : "creates it and deploys"] as const]),
    ...(options.length > 1 ? [["↑↓", "choose"] as const] : []),
    ["o", "deploy docs"],
    ["Esc", picked === undefined ? "closes" : "cancels"],
  ];
  /** The panel, with or without what a target is and the diff's kept lines; the networks scrolled to fit in `shown`. */
  const panel = ({ describe, context, shown }: { readonly describe: boolean; readonly context: number; readonly shown: number }): ReadonlyArray<Row> => {
    const first = Math.max(0, Math.min(index - shown + 1, options.length - shown));
    const choices: ReadonlyArray<Row> = options.length === 0 ? [] : [
      fit([], columns),
      fit([dim(setup.why === "noTarget" ? "Deploy to" : "Fix")], columns),
      ...Array.map(options.slice(first, first + shown), (option, at) =>
        listRow({ text: ` ${option.create ? `Create network ${option.network}` : option.network}`, after: option.create ? "new " : "yours ", chosen: first + at === index, columns })
      ),
    ];
    const diff: ReadonlyArray<Row> = Option.match(written, {
      onNone: () => [],
      onSome: Option.match({
        onNone: () => [fit([], columns), ...paragraph(`mk finds no place for the target in vite.config.ts: add targets: { ${setup.target}: { network: "${picked?.network ?? ""}", selector: "*" } } to minekube().`, columns, { tone: "warn" })],
        onSome: (after) => {
          // With no kept lines, no mark of the lines left out either: where they are needs no saying.
          const lines = Array.filter(diffLines({ before: setup.source, after, context }), ({ mark }) => context > 0 || mark !== "…");
          // Shown without the indent every line of it shares, so more of each fits.
          const indent = Math.min(...Array.map(Array.filter(lines, ({ mark, text }) => mark !== "…" && String.trim(text) !== ""), ({ text }) => text.length - String.trimStart(text).length));
          return [
            fit([], columns),
            fit([dim("vite.config.ts")], columns),
            ...Array.map(lines, (line) => fit([{ text: line.mark === "…" ? "  …" : `${line.mark} ${String.slice(line.text, indent)}`, ...diffLooks[line.mark] }], columns)),
          ];
        },
      }),
    });
    return [...paragraph(title, columns, { bold: true }), ...(describe ? paragraph(about, columns) : []), ...choices, ...diff, fit([], columns), keyHint(keys, columns)];
  };
  // The most that fits: all of it, then the diff's changed lines only, then without what a target is, then fewer networks.
  const tries = [
    { describe: true, context: 2 },
    { describe: true, context: 0 },
    { describe: false, context: 0 },
  ];
  const fitting = Array.findFirst(tries, (one) => panel({ ...one, shown: options.length }).length <= room);
  return Option.match(fitting, {
    onSome: (one) => panel({ ...one, shown: options.length }),
    onNone: () => {
      const over = panel({ describe: false, context: 0, shown: options.length }).length - room;
      return panel({ describe: false, context: 0, shown: Math.max(1, options.length - over) });
    },
  });
};

/** The targets of `vite.config.ts`, to pick the one `d` deploys to. */
export const targetRows = ({ model, columns, most }: Pane & { readonly most: number }): ReadonlyArray<Row> => {
  const dialog = model.dialog;
  if (dialog === null || dialog._tag !== "Targets") return [];
  const shown = Math.max(1, most - 4);
  const first = Math.max(0, Math.min(dialog.index - shown + 1, dialog.targets.length - shown));
  return [
    fit([{ text: "Deploy to which target?", bold: true }], columns),
    fit([], columns),
    ...Array.map(dialog.targets.slice(first, first + shown), (target, index) =>
      listRow({ text: ` ${target.name}`, after: `${target.where} `, chosen: first + index === dialog.index, columns })
    ),
    fit([], columns),
    keyHint([["Enter", "shows the deploy"], ["↑↓", "choose"], ["Esc", "cancels"]], columns),
  ];
};

/** The target's versions, newest first: Enter rolls the target back to the chosen one. */
export const versionRows = ({ model, columns, most }: Pane & { readonly most: number }): ReadonlyArray<Row> => {
  const dialog = model.dialog;
  if (dialog === null || (dialog._tag !== "Listing" && dialog._tag !== "Versions")) return [];
  if (dialog._tag === "Listing") return [fit([dim("Reading the target's versions…")], columns), fit([], columns), fit([dim("Esc closes")], columns)];
  const { versions, where } = dialog.versions;
  const shown = Math.max(1, most - 4);
  const first = Math.max(0, Math.min(dialog.index - shown + 1, versions.length - shown));
  return [
    fit([{ text: where, tone: "accent", bold: true }], columns),
    fit([], columns),
    ...(versions.length === 0 ? [fit([dim(" No version yet: d deploys the first.")], columns)] : []),
    ...Array.map(versions.slice(first, first + shown), (version, at) =>
      listRow({ text: ` ${version.id}  ${version.about}`, after: `${version.live ? "runs · " : ""}${ago(version.at, model.now)} `, chosen: first + at === dialog.index, columns })
    ),
    fit([], columns),
    fit([{ text: "Enter", tone: "key", bold: true }, dim(" rolls back to it · ↑↓ choose · "), { text: "Esc", tone: "key", bold: true }, dim(" closes")], columns),
  ];
};

export const editorRows = ({ model, columns, most }: Pane & { readonly most: number }): ReadonlyArray<Row> => {
  const dialog = model.dialog;
  if (dialog === null || dialog._tag !== "Editors") return [];
  const first = Math.max(0, Math.min(dialog.index - most + 1, model.editors.length - most));
  return [
    fit([{ text: dialog.change ? "Which editor does e open from now on?" : "Open the project in which editor?", bold: true }], columns),
    fit([], columns),
    ...Array.map(model.editors.slice(first, first + most), (editor, at) =>
      listRow({ text: ` ${editor.name}`, after: `${Array.join(editor.command, " ")} `, chosen: first + at === dialog.index, columns })
    ),
    fit([], columns),
    fit([dim("Enter opens · ↑↓ choose · Esc closes")], columns),
  ];
};

/** What the screen shows when the terminal is too small for it. */
export const tooSmall = ({ columns, rows }: { readonly columns: number; readonly rows: number }): ReadonlyArray<Row> => [
  fit([{ text: cut(` The terminal is ${columns}×${rows};`, columns), bold: true }], columns),
  fit([{ text: cut(` mk dev needs ${minimum.columns}×${minimum.rows}.`, columns) }], columns),
  fit([dim(cut(" x quits.", columns))], columns),
];
