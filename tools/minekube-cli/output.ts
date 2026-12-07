/**
 * Who reads what `mk` prints, and how it prints for them: a person at a terminal gets color, prompts and text wrapped
 * to the window; a pipe or CI gets plain text; a coding agent gets plain text with every detail, never a prompt. The
 * help (`help.ts`), the errors (`cli.ts`) and the commands' own output all read the `Output` service.
 */
import { Array, Config, Console, Context, Effect, Layer, Option, Schema, Stdio, String, Terminal } from "effect";
import { identity } from "effect/Function";
import { CliOutput, Flag, TerminalCapabilities } from "effect/cli";

/** A person (at a terminal, or reading a pipe or a CI log), or a coding agent. */
export type Audience = "human" | "agent";

export const audiences = ["human", "agent"] as const satisfies ReadonlyArray<Audience>;

/** The audience and why `mk` chose it: the variable or flag that said so. */
export interface Detected {
  readonly audience: Audience;
  /** The agent's name, when a marker named one: `claude`, `codex`, or what `AI_AGENT` says. */
  readonly agent: Option.Option<string>;
  readonly because: string;
}

/** Values of `AI_AGENT` and `AGENT` that say "no agent". */
const optOuts = ["0", "false", "no", "off"];

/**
 * Variables coding agents set in the shells they run commands in, after `@vercel/detect-agent`. Left out: markers a
 * person's own terminal has as well (Cursor's `CURSOR_TRACE_ID` in every Cursor terminal, Replit's `REPL_ID` in every
 * Repl, `COPILOT_GITHUB_TOKEN` exported for Copilot's login) and Devin's `/opt/.devin` file, which is no variable.
 */
export const markers: ReadonlyArray<readonly [variable: string, agent: string, value?: string]> = [
  ["CLAUDECODE", "claude"],
  ["CLAUDE_CODE", "claude"],
  ["CLAUDE_CODE_ENTRYPOINT", "claude"],
  ["CODEX_SANDBOX", "codex"],
  ["CODEX_CI", "codex"],
  ["CODEX_THREAD_ID", "codex"],
  ["CURSOR_AGENT", "cursor-cli"],
  ["CURSOR_EXTENSION_HOST_ROLE", "cursor-cli", "agent-exec"],
  ["GEMINI_CLI", "gemini"],
  ["ANTIGRAVITY_AGENT", "antigravity"],
  ["AUGMENT_AGENT", "augment-cli"],
  ["OPENCODE_CLIENT", "opencode"],
  ["OPENCODE", "opencode", "1"],
  ["COPILOT_MODEL", "github-copilot"],
  ["COPILOT_ALLOW_ALL", "github-copilot"],
];

/** A variable as `Config` reads it: unset and empty alike are none. */
type Lookup = (variable: string) => Option.Option<string>;

/**
 * The audience by the first rule that decides: `--output`, then `MK_OUTPUT`; then `AI_AGENT` and `AGENT`, the
 * emerging convention for any agent, where `0`, `false`, `no` and `off` opt out; then the markers of known agents.
 * Without any, a person.
 */
export const detect = ({ flag, lookup }: { readonly flag: Option.Option<Audience>; readonly lookup: Lookup }): Detected => {
  if (Option.isSome(flag)) return { audience: flag.value, agent: Option.none(), because: `--output ${flag.value}` };
  const explicit = lookup("MK_OUTPUT");
  if (Option.isSome(explicit) && (explicit.value === "human" || explicit.value === "agent")) {
    return { audience: explicit.value, agent: Option.none(), because: `MK_OUTPUT=${explicit.value}` };
  }
  for (const variable of ["AI_AGENT", "AGENT"]) {
    const value = Option.map(lookup(variable), String.trim);
    if (Option.isNone(value) || value.value === "") continue;
    if (optOuts.includes(String.toLowerCase(value.value))) return { audience: "human", agent: Option.none(), because: `${variable}=${value.value}` };
    return { audience: "agent", agent: Option.some(value.value), because: variable };
  }
  for (const [variable, agent, expected] of markers) {
    const value = lookup(variable);
    if (Option.isSome(value) && (expected === undefined || value.value === expected)) return { audience: "agent", agent: Option.some(agent), because: variable };
  }
  return { audience: "human", agent: Option.none(), because: "no agent marker" };
};

/** Every variable `detect` reads, through `Config`, so a test's `ConfigProvider` stands in for the environment. */
const variables = [...new Set(["MK_OUTPUT", "AI_AGENT", "AGENT", ...Array.map(markers, ([variable]) => variable)])];

/** The audience from the environment, after `--output` when given. */
export const detected = (flag: Option.Option<Audience>) =>
  Effect.map(
    Config.all(Array.map(variables, (variable) => Config.option(Config.String(variable)))),
    (values) => {
      const found = new Map(Array.zip(variables, values));
      return detect({ flag, lookup: (variable) => Option.filter(found.get(variable) ?? Option.none(), (value) => value !== "") });
    },
  );

/**
 * `--output` as `mk` was called with it, read before the command line is parsed: the help that `--help` prints must
 * follow it too, and Effect hands a global setting only to the command's handler. Nothing after `--` counts.
 */
export const outputFlag = (args: ReadonlyArray<string>): Option.Option<Audience> => {
  const end = args.indexOf("--");
  const before = end === -1 ? args : Array.take(args, end);
  let found = Option.none<Audience>();
  for (const [index, arg] of before.entries()) {
    const value = arg === "--output" ? before[index + 1] : String.startsWith(arg, "--output=") ? String.slice(arg, 9) : undefined;
    if (value === "human" || value === "agent") found = Option.some(value);
  }
  return found;
};

/** How `mk` prints for its audience. */
export interface Printing {
  readonly audience: Audience;
  readonly agent: Option.Option<string>;
  /** Colors and bold on standard output. */
  readonly color: boolean;
  /** Whether `mk` may ask: a person, with a terminal on both standard input and output. */
  readonly interactive: boolean;
  /** The terminal's columns; 80 off a terminal unless `COLUMNS` says otherwise. */
  readonly width: number;
}

/** How this run of `mk` prints: `cli.ts` sets it from `make`; plain text for a person otherwise, as in a test. */
export const Output = Context.Reference<Printing>("@minekube/cli/output", {
  defaultValue: () => ({ audience: "human", agent: Option.none(), color: false, interactive: false, width: 80 }),
});

const forcing = (value: Option.Option<string>) => Option.isSome(value) && value.value !== "" && value.value !== "0" && String.toLowerCase(value.value) !== "false";

/**
 * The output for `args`, from the terminal and the environment: color on a terminal unless `NO_COLOR` (or
 * `TERM=dumb`), forced off one by `FORCE_COLOR`, never for an agent; prompts only for a person at a terminal.
 */
export const make = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { audience, agent } = yield* detected(outputFlag(args));
    const stdio = yield* Stdio.Stdio;
    const terminal = yield* Terminal.Terminal;
    const env = yield* Config.all({
      noColor: Config.option(Config.String("NO_COLOR")),
      forceColor: Config.option(Config.String("FORCE_COLOR")),
      term: Config.option(Config.String("TERM")),
      columns: Config.option(Config.Int("COLUMNS")),
    }).pipe(Effect.orElseSucceed(() => ({ noColor: Option.none(), forceColor: Option.none(), term: Option.none(), columns: Option.none() })));
    const stdout = yield* stdio.stdoutIsTerminal;
    const stdin = yield* stdio.stdinIsTerminal;
    const dumb = Option.contains(env.term, "dumb");
    const noColor = Option.isSome(env.noColor) && env.noColor.value !== "";
    const columns = stdout ? yield* terminal.columns : 0;
    return identity<Printing>({
      audience,
      agent,
      color: audience === "human" && !dumb && !noColor && (stdout || forcing(env.forceColor)),
      interactive: audience === "human" && !dumb && stdin && stdout,
      width: columns > 0 ? columns : Option.getOrElse(Option.filter(env.columns, (n) => n > 0), () => 80),
    });
  }).pipe(Effect.orDie);

/** Effect's own terminal answers (its help, prompts and wizard) from the `Output`. */
export const capabilities = (output: Printing) =>
  Layer.succeed(TerminalCapabilities.TerminalCapabilities, {
    canColor: output.color,
    canAnimate: output.color,
    canPrompt: output.interactive,
  });

/** Styles for text on standard output, plain without color. */
export const styles = (color: boolean) => {
  const code = (open: number, close: number) => (text: string) => (color && text !== "" ? `\x1b[${open}m${text}\x1b[${close}m` : text);
  return { bold: code(1, 22), dim: code(2, 22), cyan: code(36, 39), green: code(32, 39), yellow: code(33, 39), red: code(31, 39) };
};

export type Styles = ReturnType<typeof styles>;

/** `count` spaces, none for a count below one. */
export const spaces = (count: number) => String.repeat(" ", count);

/** The cells `text` takes in a terminal, without its color codes. */
export const width = CliOutput.displayWidth;

/**
 * `text` wrapped to `columns`, each line after the first indented by `indent`, broken only between words: a word
 * longer than a line (a URL) gets a line of its own. Line breaks in `text` stay.
 */
export const wrap = ({ text, columns, indent = 0 }: { readonly text: string; readonly columns: number; readonly indent?: number }): ReadonlyArray<string> => {
  const room = Math.max(columns - indent, 20);
  const wrapped = Array.flatMap(String.split(text, "\n"), (paragraph) => {
    const lines: string[] = [];
    let line = "";
    for (const word of Array.filter(String.split(paragraph, " "), (part) => part !== "")) {
      if (line === "") line = word;
      else if (width(line) + 1 + width(word) <= room) line = `${line} ${word}`;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
    return lines;
  });
  return Array.map(wrapped, (line, index) => (index === 0 || line === "" ? line : `${spaces(indent)}${line}`));
};

/**
 * Rows as columns aligned to their widest cell, two spaces apart, each line indented by `indent`; the last column
 * wraps under itself when the line would pass `columns`. A header row, when given, is dimmed.
 */
export const table = (options: {
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly columns: number;
  readonly indent?: number;
  readonly header?: ReadonlyArray<string>;
  readonly styles?: Styles;
}) => {
  const { rows } = options;
  const all = options.header === undefined ? rows : [options.header, ...rows];
  const count = Math.max(0, ...Array.map(all, (row) => row.length));
  const widths = Array.makeBy(count, (column) => Math.max(0, ...Array.map(all, (row) => (column < row.length - 1 ? width(row[column] ?? "") : 0))));
  const indent = spaces(options.indent ?? 0);
  return Array.flatMap(all, (row, index) => {
    const lead = Array.join(Array.map(Array.take(row, row.length - 1), (cell, column) => `${cell}${spaces((widths[column] ?? 0) - width(cell))}`), "  ");
    const start = row.length > 1 ? `${lead}  ` : "";
    const last = row[row.length - 1] ?? "";
    const offset = (options.indent ?? 0) + width(start);
    const lines = offset + 20 <= options.columns ? wrap({ text: last, columns: options.columns, indent: offset }) : [last];
    const text = String.trimEnd(Array.join(lines, "\n"));
    const line = String.trimEnd(`${indent}${start}${text}`);
    return [index === 0 && options.header !== undefined && options.styles !== undefined ? options.styles.dim(line) : line];
  });
};

/** `--json` of the commands that list or show: what the API answered, as JSON on one line, for scripts and agents. */
export const jsonFlag = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print it as JSON, as the API answers it."));

/** `value` as JSON on one line, by `schema`. */
export const printJson = <S extends Schema.Top>(schema: S) => (value: S["Type"]) =>
  Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(schema))(value), Console.log);

/** `to` with what it logs going where it prints errors: stdout stays for what a machine reads, as JSON lines. */
export const logsOnStderr = (to: Console.Console): Console.Console => ({
  assert: (condition, ...args) => to.assert(condition, ...args),
  clear: () => to.clear(),
  count: (label) => to.count(label),
  countReset: (label) => to.countReset(label),
  debug: (...args) => to.error(...args),
  dir: (item) => to.error(item),
  dirxml: (...args) => to.error(...args),
  error: (...args) => to.error(...args),
  group: (...args) => to.group(...args),
  groupCollapsed: (...args) => to.groupCollapsed(...args),
  groupEnd: () => to.groupEnd(),
  info: (...args) => to.error(...args),
  log: (...args) => to.error(...args),
  table: (data) => to.error(data),
  time: (label) => to.time(label),
  timeEnd: (label) => to.timeEnd(label),
  timeLog: (label, ...args) => to.timeLog(label, ...args),
  trace: (...args) => to.error(...args),
  warn: (...args) => to.warn(...args),
});
