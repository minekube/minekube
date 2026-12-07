/**
 * `mk dev` as lines, the default: each event of the session as one line with its source in front (`build`, `main`,
 * `server`, `api`, …), errors and warnings highlighted, in the terminal's own scrollback, searchable and copyable. A
 * person at a terminal also gets a bar of keys, redrawn below the newest line, as `wrangler dev` has; a pipe and a
 * coding agent get the same lines without it, and without color unless `FORCE_COLOR` asks for it.
 *
 * `/` turns the bar into a console: a command line for the dev server or an instance, as their own consoles are, its
 * answer printed as that server's lines. `e` opens the project in the person's editor.
 *
 * The session runs in a fiber of this scope, so `x`, `q`, Ctrl-C or a crash here stop what it started before the
 * terminal is given back.
 */
import { exitNow, givesBackOnExit } from "./processes.ts";
import { BunTerminal } from "@effect/platform-bun";
import { Array, Cause, Deferred, Effect, Exit, Fiber, Option, Queue, Stream, String, Terminal } from "effect";
import { Prompt } from "effect/cli";
import { type Action, type Stopping, stoppingLine } from "./dev-session.ts";
import { describe, devServerSource, type DevEvent, printable, type Filter, filters, level, type Session, source, shows } from "./dev-events.ts";
import type { Editor, Found } from "./editor.ts";

/** How wide the source column is. */
const sourceColumns = 7;

const sgr = (codes: string, text: string, color: boolean) => (color ? `\u001b[${codes}m${text}\u001b[0m` : text);

/** Colors for sources, by name; an instance gets one of `rotation` by its name. */
const sourceColors: { readonly [source: string]: string } = {
  build: "36",
  deploy: "35",
  dev: "1",
  server: "32",
  client: "34",
  daemon: "34",
  docs: "2",
  api: "90",
  relay: "90",
  host: "90",
};
const rotation = ["32", "33", "34", "35", "36"];

const colorOf = (name: string) => {
  const known = sourceColors[name];
  if (known !== undefined) return known;
  return rotation[Bun.hash.crc32(name) % rotation.length] ?? "32";
};

/** The source, cut or padded to its column. */
const column = (raw: string) => {
  const name = printable(raw);
  const cut = Bun.stringWidth(name) > sourceColumns ? `${String.slice(name, 0, sourceColumns - 1)}…` : name;
  return `${cut}${String.repeat(" ", sourceColumns - Bun.stringWidth(cut))}`;
};

/** The event as its line, `source │ text`, each of its lines so, or none for one that tells nothing on its own. */
export const lineOf = ({ event, color }: { readonly event: DevEvent; readonly color: boolean }): Option.Option<string> =>
  Option.map(describe(event), (text) => {
    const from = source(event);
    const severity = level(event);
    const prefix = `${sgr(colorOf(from), column(from), color)} ${sgr("2", "│", color)} `;
    const lines = String.split(String.trimEnd(text), /\r?\n/u);
    return Array.join(Array.map(lines, (line) => `${prefix}${severity === "error" ? sgr("31", line, color) : severity === "warn" ? sgr("33", line, color) : line}`), "\n");
  });

/** Prints each event `filter` shows as its line, for a pipe or a coding agent: no keys, and color only if asked. */
export const printEach = ({ filter, color }: { readonly filter: Filter; readonly color: boolean }) => (event: DevEvent) =>
  shows(filter)(event)
    ? Option.match(lineOf({ event, color }), {
      onNone: () => Effect.void,
      onSome: (line) => Effect.sync(() => void (level(event) === "info" ? process.stdout : process.stderr).write(`${line}\n`)),
    })
    : Effect.void;

const write = (text: string) => Effect.sync(() => void process.stdout.write(text));

/** What the bar says of the session: where players join, each instance's state and players, whether the dev server runs. */
interface Status {
  joins: Option.Option<string>;
  readonly instances: Map<string, { readonly phase: string; readonly players: number }>;
  serverUp: boolean;
}

const emptyStatus = (): Status => ({ joins: Option.none(), instances: new Map(), serverUp: false });

/** Takes what `event` tells of the session into `status`. */
const track = (status: Status, event: DevEvent) => {
  if (event._tag === "Session" && event.joins !== undefined) status.joins = Option.some(event.joins);
  if (event._tag === "InstanceStatus") status.instances.set(event.name, { phase: event.phase, players: event.players });
  if (event._tag === "ServerStatus") status.serverUp = event.up;
};

const phaseWord = (phase: string) =>
  phase === "Ready" ? "ready" : phase === "Stopped" ? "sleeping" : phase === "Failed" ? "failed" : phase === "Stopping" || phase === "Terminating" ? "stopping" : "starting";

/** The console's command line, while it is open. */
interface ConsoleLine {
  target: string;
  text: string;
  /** Where in the history ↑ and ↓ are, `history.length` for the line being typed. */
  recalled: number;
}

/** The bar of keys, with the session's status in front where the terminal is wide enough, never wrapping. */
export const barOf = ({ status, filter, columns, color, stopping, editor }: {
  readonly status: Status;
  readonly filter: Filter;
  readonly columns: number;
  readonly color: boolean;
  readonly stopping: boolean;
  readonly editor: string;
}) => {
  const room = Math.max(1, columns - 1);
  if (stopping) return sgr("33;1", String.slice(" Stopping what mk dev started… Ctrl-C again forces", 0, room), color);
  // The keys, those it can do without last: copy, docs, deploy and reload go first where it is narrow.
  const all: ReadonlyArray<readonly [key: string, label: string, keep: number]> = [
    ["c", "client", 9],
    ["r", "reload", 3],
    ["d", "deploy", 2],
    ["l", `logs: ${filter}`, 8],
    ["e", editor, 6],
    ["/", "console", 7],
    ["t", "devtools", 4],
    ["o", "docs", 1],
    ["y", "copy", 0],
    ["x", "quit", 10],
  ];
  const render = (keys: ReadonlyArray<readonly [string, string, number]>, colored: boolean) =>
    Array.join(Array.map(keys, ([key, label]) => `${colored ? sgr("1", `[${key}]`, color) : `[${key}]`} ${label}`), "  ");
  const instances = Array.map([...status.instances], ([name, { phase, players }]) => `${name} ${phaseWord(phase)}${players > 0 ? ` ${players}p` : ""}`);
  const state = Array.join([...Option.toArray(status.joins), ...instances], " · ");
  // The state stays while the keys it can do without go, then the join address goes, then the state; then more keys.
  const fewer = (drop: number) => Array.filter(all, ([, , keep]) => keep > drop);
  const states = Array.filter([state, Array.join(instances, " · ")], (candidate) => candidate !== "");
  for (const [shown, most] of Array.flatMap([5, 7], (most) => Array.map(states, (candidate) => [candidate, most] as const))) {
    for (let drop = -1; drop <= most; drop++) {
      const keys = fewer(drop);
      if (Bun.stringWidth(` ${shown}  │  ${render(keys, false)}`) <= room) return ` ${sgr("36", shown, color)}  ${sgr("2", "│", color)}  ${render(keys, true)}`;
    }
  }
  let keys = all;
  for (let drop = 0; drop <= 10 && Bun.stringWidth(` ${render(keys, false)}`) > room; drop++) keys = fewer(drop);
  if (Bun.stringWidth(` ${render(keys, false)}`) <= room) return ` ${render(keys, true)}`;
  return String.slice(` ${render(keys, false)}`, 0, room);
};

/**
 * What a person sees of `mk dev` in a terminal `columns` wide once `events` came: the line of each that `filter`
 * shows, then the bar of keys. Nothing in it depends on the time or the terminal: for docs and their snapshots.
 */
export const screenOf = ({ events, columns, color, filter = "default", editor = "editor" }: {
  readonly events: ReadonlyArray<DevEvent>;
  readonly columns: number;
  readonly color: boolean;
  readonly filter?: Filter;
  readonly editor?: string;
}) => {
  const status = emptyStatus();
  const lines = Array.flatMap(events, (event) => {
    track(status, event);
    return shows(filter)(event) ? Option.toArray(lineOf({ event, color })) : [];
  });
  return Array.join([...lines, barOf({ status, filter, columns, color, stopping: false, editor })], "\n");
};

/** The console's line in place of the bar: the target, what is typed, and the keys it takes where there is room. */
const consoleBar = ({ line, columns, color }: { readonly line: ConsoleLine; readonly columns: number; readonly color: boolean }) => {
  const room = Math.max(1, columns - 1);
  const prompt = ` ${line.target}> `;
  const hint = "   Enter sends · Tab server · ↑↓ history · Esc logs";
  const typed = Bun.stringWidth(prompt) + Bun.stringWidth(line.text) + 1;
  // What is typed shows its end, as a console's line scrolls.
  const shownText = typed <= room ? line.text : String.slice(line.text, typed - room);
  const withHint = typed + Bun.stringWidth(hint) <= room ? sgr("2", hint, color) : "";
  return `${sgr("1;36", prompt, color)}${shownText}${sgr("7", " ", color)}${withHint}`;
};

/** What the person's editor is to the lines: what detection found, and how to open and remember one. */
export interface EditorKeys<R> {
  readonly found: Found;
  readonly open: (editor: Editor) => Effect.Effect<string, never, R>;
  readonly remember: (editor: Editor) => Effect.Effect<void, never, R>;
}

/**
 * Prints the session `events` as lines with the bar of keys below them, until `x`, `q` or Ctrl-C, then stops the
 * session and takes the bar away. A session that fails ends this the same way, with its failure.
 */
export const run = Effect.fn("lines")(function* <E, R, R2>(
  events: Stream.Stream<DevEvent, E, R>,
  options: {
    readonly color: boolean;
    readonly filter: Filter;
    readonly actions: ReadonlyArray<Action<R2>>;
    readonly copied: (text: string) => Effect.Effect<void, never, R2>;
    readonly editor: EditorKeys<R2>;
    /** Sends a console command to `target` (the dev server, `server`, or an instance by name): its answer, or why not. */
    readonly send: (target: string, command: string) => Effect.Effect<string, string, R2>;
    readonly stopping: Stopping<R2>;
  },
) {
  const terminal = yield* BunTerminal.make(() => false);
  const status = emptyStatus();
  // What the keys' actions act on: the session as the last Session event tells it.
  let current = Option.none<Session>();
  let editor = options.editor.found.chosen;
  const editorLabel = () => Option.match(editor, { onNone: () => "editor", onSome: (chosen) => chosen.name });
  const view = { filter: options.filter, columns: yield* terminal.columns, stopping: false, console: Option.none<ConsoleLine>(), paused: false };
  const history: Array<string> = [];
  let barWidth = 0;
  const held: Array<string> = [];
  const bar = () => {
    const drawn = barNow();
    barWidth = Bun.stringWidth(drawn);
    return drawn;
  };
  const barNow = () =>
    Option.match(view.console, {
      onNone: () => barOf({ status, filter: view.filter, columns: view.columns, color: options.color, stopping: view.stopping, editor: editorLabel() }),
      onSome: (line) => consoleBar({ line, columns: view.columns, color: options.color }),
    });
  // Each line takes the bar's row, and the bar comes back below it; while a prompt has the terminal, lines wait.
  const print = (line: string) =>
    Effect.suspend(() => {
      if (view.paused) return Effect.sync(() => void held.push(line));
      return write(`\r\u001b[2K${line}\n${bar()}`);
    });
  const redraw = Effect.suspend(() => (view.paused ? Effect.void : write(`\r\u001b[2K${bar()}`)));
  // A terminal made narrower wraps the bar drawn before onto more rows: those go before it is drawn again.
  const resized = (columns: number) =>
    Effect.suspend(() => {
      const rows = Math.max(1, Math.ceil(barWidth / Math.max(1, columns)));
      view.columns = columns;
      return view.paused ? Effect.void : write(`\r${rows > 1 ? `\u001b[${rows - 1}A` : ""}\u001b[J${bar()}`);
    });
  const tellAs = (from: string, text: string, severity: "info" | "warn" | "error" = "info") =>
    Effect.forEach(String.split(text, /\r?\n/u), (part) =>
      Option.match(lineOf({ event: { _tag: "Log", source: from, level: severity, text: part }, color: options.color }), { onNone: () => Effect.void, onSome: print }), { discard: true, concurrency: 1 });
  const say = (text: string, severity: "info" | "warn" | "error" = "info") => tellAs("dev", text, severity);

  // The cursor hides behind the bar; the bar goes, and the cursor comes back, however this ends.
  yield* Effect.acquireRelease(Effect.andThen(write("\u001b[?25l"), redraw), () => write("\r\u001b[2K\u001b[?25h"));
  // Also when mk exits without closing this scope: a third Ctrl-C, a crash.
  yield* givesBackOnExit("\r\u001b[2K\u001b[?25h");

  const take = (event: DevEvent) =>
    Effect.suspend(() => {
      if (event._tag === "Session") current = Option.some(event);
      track(status, event);
      if (!shows(view.filter)(event)) return event._tag === "InstanceStatus" || event._tag === "Session" ? redraw : Effect.void;
      return Option.match(lineOf({ event, color: options.color }), { onNone: () => redraw, onSome: print });
    });

  const crashed = yield* Deferred.make<never>();
  const guarded = <A, E2, R3>(loop: Effect.Effect<A, E2, R3>) =>
    Effect.forkScoped(loop.pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Deferred.die(crashed, Cause.squash(cause))))));
  yield* guarded(Effect.gen(function* () {
    const sizes = yield* terminal.size;
    return yield* Effect.forever(Effect.gen(function* () {
      const next = yield* Queue.take(sizes);
      yield* resized(next.columns);
    }));
  }));

  const ended = yield* Deferred.make<void, E>();
  const session = yield* Effect.forkScoped(Stream.runForEach(events, take).pipe(Effect.onExit((exit) =>
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Deferred.done(ended, exit)
  )));

  const running = new Set<string>();
  const start = (action: Action<R2>) =>
    Effect.gen(function* () {
      if (running.has(action.key)) return yield* say(`[${action.key}] still runs: its lines are above`);
      running.add(action.key);
      yield* say(action.starting);
      yield* Effect.forkScoped(Stream.runForEach(action.run(current), take).pipe(Effect.ensuring(Effect.sync(() => running.delete(action.key)))));
    });

  const keys = yield* terminal.readInput;

  /** Asks which editor, with the terminal's own select, the lines held meanwhile; the keys typed into it are its own. */
  const choose = (message: string) =>
    Effect.gen(function* () {
      view.paused = true;
      yield* write("\r\u001b[2K\u001b[?25h");
      const picked = yield* Prompt.run(Prompt.Select({
        message,
        choices: Array.map(options.editor.found.all, (candidate) => ({ title: candidate.name, value: candidate, description: Array.join(candidate.command, " ") })),
      })).pipe(Effect.provideService(Terminal.Terminal, terminal), Effect.option);
      yield* Queue.clear(keys);
      view.paused = false;
      yield* write("\u001b[?25l");
      yield* write(Array.join(Array.map(held.splice(0), (line) => `${line}\n`), ""));
      yield* redraw;
      return picked;
    });

  const openEditor = (change: boolean) =>
    Effect.gen(function* () {
      const root = Option.match(current, { onNone: () => "", onSome: (session) => session.root });
      if (root === "") return yield* say("Nothing to open yet: the session is still starting", "warn");
      if (options.editor.found.all.length === 0) return yield* say("No editor found: set $VISUAL to its command (code, cursor, zed, idea, subl, …)", "warn");
      if (change || Option.isNone(editor)) {
        if (options.editor.found.all.length === 1 && Option.isNone(editor)) editor = Array.head(options.editor.found.all);
        else {
          const picked = yield* choose(change ? "Open the project in which editor from now on?" : "Open the project in which editor? (E changes it later)");
          if (Option.isNone(picked)) return yield* redraw;
          editor = picked;
          yield* options.editor.remember(picked.value);
          if (change) return yield* say(`[e] opens ${picked.value.name} from now on`);
        }
      }
      if (Option.isNone(editor)) return;
      // The keys go on meanwhile: an editor that stays in the foreground takes a few seconds to say anything.
      yield* Effect.forkScoped(Effect.flatMap(options.editor.open(editor.value), (opened) => say(opened)));
    });

  /** Who the console can send to: the dev server while it runs, and each instance that runs. */
  const targets = (): ReadonlyArray<string> => [
    ...(status.serverUp ? [devServerSource] : []),
    ...Array.map(Array.filter([...status.instances], ([, { phase }]) => phase === "Ready" || phase === "Joined"), ([name]) => name),
  ];

  const consoleKey = (line: ConsoleLine, input: Terminal.UserInput) =>
    Effect.gen(function* () {
      const { key } = input;
      const char = Option.getOrElse(input.input, () => "");
      if (key.name === "escape") {
        view.console = Option.none();
        return yield* redraw;
      }
      if (key.name === "return" || key.name === "enter") {
        const command = String.trim(String.replace(line.text, /^\//u, ""));
        line.text = "";
        line.recalled = history.length;
        if (command === "") return yield* redraw;
        if (history[history.length - 1] !== command) history.push(command);
        line.recalled = history.length;
        const target = line.target;
        yield* tellAs(target, `> ${command}`);
        // The answer comes when it comes; the line is free meanwhile.
        yield* Effect.forkScoped(options.send(target, command).pipe(
          Effect.matchEffect({
            onFailure: (why) => tellAs(target, why, "error"),
            onSuccess: (answer) => tellAs(target, answer === "" ? "(no answer)" : answer),
          }),
        ));
        return;
      }
      if (key.name === "tab") {
        const all = targets();
        if (all.length === 0) return yield* say("No server runs to send commands to: join an instance, or start the dev server (mk server)", "warn");
        const index = all.indexOf(line.target);
        line.target = all[(index + (key.shift ? all.length - 1 : 1)) % all.length] ?? line.target;
        return yield* redraw;
      }
      if (key.name === "up" || key.name === "down") {
        line.recalled = Math.max(0, Math.min(history.length, line.recalled + (key.name === "up" ? -1 : 1)));
        line.text = history[line.recalled] ?? "";
        return yield* redraw;
      }
      if (key.name === "backspace") line.text = String.slice(line.text, 0, -1);
      else if (key.ctrl && key.name === "u") line.text = "";
      else if (!key.ctrl && !key.meta && char !== "" && !/\p{Cc}/u.test(char)) line.text = `${line.text}${char}`;
      return yield* redraw;
    });

  const input = Effect.gen(function* () {
    while (true) {
      const next = yield* Effect.result(Queue.take(keys));
      if (next._tag === "Failure") return;
      const { key } = next.success;
      const char = Option.getOrElse(next.success.input, () => "");
      if (key.ctrl && (key.name === "c" || key.name === "d")) return;
      if (Option.isSome(view.console)) {
        yield* consoleKey(view.console.value, next.success);
        continue;
      }
      if (char === "x" || char === "q") return;
      if (char === "/") {
        const all = targets();
        if (all.length === 0) yield* say("No server runs to send commands to: join an instance, or start the dev server (mk server)", "warn");
        else {
          view.console = Option.some({ target: all[0] ?? devServerSource, text: "", recalled: history.length });
          yield* redraw;
        }
      } else if (char === "l") {
        const index = filters.indexOf(view.filter);
        view.filter = filters[(index + 1) % filters.length] ?? "default";
        yield* say(`Logs: ${view.filter} (l cycles: ${Array.join(filters, ", ")}). Earlier lines stay as they were.`);
      } else if (char === "e" || char === "E") {
        yield* openEditor(char === "E");
      } else if (char === "y") {
        const joins = status.joins;
        if (Option.isNone(joins)) yield* say("Nothing to copy yet: the session is still starting", "warn");
        else {
          yield* write(`\u001b]52;c;${Buffer.from(joins.value).toString("base64")}\u0007`);
          yield* options.copied(joins.value);
          yield* say(`Copied ${joins.value}: paste it into Multiplayer → Direct Connection`);
        }
      } else {
        const action = Array.findFirst(options.actions, (candidate) => candidate.key === char);
        if (Option.isSome(action)) yield* start(action.value);
      }
    }
  });

  yield* Effect.raceFirst(input, Effect.raceFirst(Deferred.await(crashed), Effect.asVoid(Deferred.await(ended))));
  const early = yield* Deferred.poll(ended);
  if (Option.isSome(early)) return yield* Deferred.await(ended);
  view.console = Option.none();
  view.stopping = true;
  yield* say(stoppingLine, "warn");
  yield* options.stopping.request;
  // The session stops on its own, each part telling as it goes; Ctrl-C, x or q again forces it.
  // Ctrl-C, Ctrl-D, x or q; never once the keys ended.
  const stopKey = Effect.gen(function* () {
    while (true) {
      const next = yield* Effect.result(Queue.take(keys));
      if (next._tag === "Failure") return yield* Effect.never;
      const { key } = next.success;
      const char = Option.getOrElse(next.success.input, () => "");
      if ((key.ctrl && (key.name === "c" || key.name === "d")) || char === "x" || char === "q") return;
    }
  });
  const again = Effect.gen(function* () {
    yield* stopKey;
    // A third one ends mk at once, whatever the forced stop still waits for.
    yield* Effect.forkScoped(Effect.andThen(stopKey, exitNow(130)));
    const why = yield* options.stopping.force;
    yield* say(why, "warn");
    yield* Fiber.interrupt(session);
  });
  yield* Effect.raceFirst(again, Effect.exit(Deferred.await(ended)));
  yield* say("Stopped what mk dev started.");
  const exit = yield* Deferred.poll(ended);
  if (Option.isSome(exit)) yield* exit.value;
});
