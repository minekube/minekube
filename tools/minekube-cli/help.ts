/**
 * `mk`'s help, rendered from what Effect's CLI knows of each command (`CommandSpec`): its summary
 * (`Command.withShortDescription`), its description, the groups of `Command.withSubcommands`, its examples
 * (`Command.withExamples`), and every flag's default and environment variable. Effect's own formatter neither wraps
 * text nor shows defaults, so this one does, for a person or a coding agent (`output.ts`).
 */
import { Array, Config, Console, Context, Option, String } from "effect";
import { CliOutput, type Command, CommandSpec, Flag, GlobalFlag, type HelpDoc } from "effect/cli";
import { defaults, slots } from "@minekube/vite/DevSlot";
import { audiences, type Audience, type Printing, spaces, styles, width, wrap } from "./output.ts";

/** The environment variable a flag falls back to, for its help: `fromEnv` sets it. */
export class EnvVar extends Context.Service<EnvVar, string>()("@minekube/cli/help/EnvVar") {}

/** A default only running `mk` knows (it moves with the dev slot), as its help names it. */
export class ShownDefault extends Context.Service<ShownDefault, string>()("@minekube/cli/help/ShownDefault") {}

/** A string flag that falls back to the environment variable `variable`, which its help names. */
export const fromEnv = (variable: string) => (flag: Flag.Flag<string>) =>
  flag.pipe(Flag.withFallbackConfig(Config.String(variable)), Flag.annotate(EnvVar, variable));

/** Names a flag's default for its help, where `Flag.withDefault` gets it from an effect. */
export const shownDefault = (text: string) => <A>(flag: Flag.Flag<A>) => Flag.annotate(flag, ShownDefault, text);

/** The longest a summary may be, so the command list fits in 80 columns. */
export const summaryLimit = 60;

/** Where the CLI reference documents `mk <path>`, path without the root. */
export const docsUrl = (path: ReadonlyArray<string>) =>
  path.length === 0 ? "https://minekube.com/cli/" : `https://minekube.com/cli/#mk-${Array.join(path, "-")}`;

/** `--output`: the audience, else detected (`output.ts`). The help reads it before parsing, as `outputFlag`. */
export const OutputSetting = GlobalFlag.Setting("output")({
  flag: Flag.Literals("output", audiences).pipe(
    Flag.optional,
    Flag.withDescription("Print for a person or a coding agent; or MK_OUTPUT. Detected from AI_AGENT, CLAUDECODE and similar by default."),
  ),
});

/** What `mk` reads from the environment, for the reference and an agent's help. */
export const environment: ReadonlyArray<readonly [variable: string, what: string]> = [
  ["MINEKUBE_HOME", "Where the CLI keeps the dev servers, Java, its sessions and downloads. Default `~/.minekube`."],
  ["MINEKUBE_DEV_SLOT", `Which dev setup on this machine this is, 0 to ${slots - 1}: slot N moves every port of the dev server, the dev network, the devtools, the daemon, the local API and relay by N×100, for a second setup next to the first. Its directories in the Minekube home end in \`-N\` (\`server-N\`, \`network-N\`, \`clients-N\`), and its API keeps its own state. Default 0.`],
  ["MINEKUBE_DEV", "`0` runs the servers of `mk server` and `mk dev` as production runs them: only players with `minekube.dev` see the runtime's notices in game, and nobody becomes an operator. Unset, they are development instances (`MINEKUBE_DEV=1` for the runtime), where every player sees them and your account (`mk login`) becomes an operator."],
  ["MINEKUBE_API", `The Minekube API's URL, instead of \`--api\`; it goes before \`api\` in vite.config.ts. Default \`http://localhost:${defaults.api}\`, the local API.`],
  ["MINEKUBE_API_TOKEN", "A token of the API's issuer, to act as its admin instead of as your account (`mk login`). Unneeded at the local API, where `mk` is the admin."],
  ["MINEKUBE_DIST", "Where a release of the CLI downloads its runtimes, SDK packages, relay and local API bundle, instead of the release it came from. Files already in the cache need none."],
  ["MINEKUBE_RELEASES", "The GitHub releases `mk upgrade`, the installers and the update notice take mk from, such as a fork's `https://github.com/<owner>/<repo>/releases`. Default: those of the release this mk came from."],
  ["MINEKUBE_NO_UPDATE_CHECK", "`1` turns off the line that says a newer mk is out. Without it, a release of mk asks at most once a day, never for an agent or in CI (`CI` set)."],
  ["MINEKUBE_RELAY", "The relay's URL for `mk share`, instead of `--relay`."],
  ["MINEKUBE_PUBLISH_KEY", "The key the relay was deployed with, for `mk share`."],
  ["MK_OUTPUT", "`human` or `agent`, instead of `--output`. Without either, `mk` prints for an agent when `AI_AGENT` or `AGENT` is set (`0`, `false`, `no` or `off` opt out), or a marker of a known agent such as `CLAUDECODE` or `CODEX_SANDBOX`: full detail, no color, no prompts."],
];

/** Effect's built-in global flags, without the wizard for an agent: it could only wait for answers nobody gives. */
export const builtInFlags = (audience: Audience) =>
  audience === "agent" ? [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions, GlobalFlag.LogLevel] : GlobalFlag.BuiltIns;

/** How Effect's built-in global flags read in `mk`'s help: shorter, each choice named once. */
const builtIns: Record<string, { readonly value?: string; readonly description: string }> = {
  help: { description: "Show help for mk or a command" },
  version: { description: "Show the version" },
  wizard: { description: "Prompt for a command's arguments and flags" },
  completions: { value: "<shell>", description: "Print a completion script: bash, zsh, fish or powershell" },
  "log-level": { value: "<level>", description: "Log at this level and above: trace, debug, info, warn, error, fatal, all or none" },
  output: { value: "<human|agent>", description: "Print for a person or an agent; detected by default" },
};

/** Global flags a person rarely needs: a line at the end of `mk --help`. */
const rare = ["log-level", "completions", "wizard"];

/** A value for help text: a string as it is, anything else as JSON would show it. */
const shown = (value: unknown): Option.Option<string> => {
  if (typeof value === "string") return value === "" ? Option.none() : Option.some(value);
  if (typeof value === "number") return Option.some(globalThis.String(value));
  if (value === true) return Option.some("true");
  return Option.none();
};

/** What a flag or argument takes and does without being given: its choices, default and environment variable. */
export interface Facts {
  /** The choices, unless the flag's column names them already. */
  readonly choices: Option.Option<ReadonlyArray<string>>;
  readonly default: Option.Option<string>;
  readonly env: Option.Option<string>;
  readonly repeatable: boolean;
}

export const factsOf = (param: CommandSpec.Flag | CommandSpec.Argument): Facts => ({
  choices: param.type._tag === "Choice" && !("scope" in param && inlineChoices(param.type)) ? Option.some(param.type.values) : Option.none(),
  default: Option.orElse(
    Context.getOption(param.annotations, ShownDefault),
    () => Option.flatMap(Array.findFirst(param.fallbacks, (entry) => entry._tag === "Default"), (entry) => (entry._tag === "Default" ? shown(entry.value) : Option.none())),
  ),
  env: Context.getOption(param.annotations, EnvVar),
  repeatable: param.variadic !== undefined,
});

/** `[one of: …] [default: …] [env: …] [repeatable]`, as the terminal help shows the facts. */
const facts = (param: CommandSpec.Flag | CommandSpec.Argument) => {
  const known = factsOf(param);
  return Array.join([
    ...Option.match(known.choices, { onNone: () => [], onSome: (values) => [`[one of: ${Array.join(values, ", ")}]`] }),
    ...Option.match(known.default, { onNone: () => [], onSome: (value) => [`[default: ${value}]`] }),
    ...Option.match(known.env, { onNone: () => [], onSome: (variable) => [`[env: ${variable}]`] }),
    ...(known.repeatable ? ["[repeatable]"] : []),
  ], " ");
};

/** Choices short enough to stand in the flag's column: `<paper|minestom>`. */
const inlineChoices = (type: CommandSpec.Type) => type._tag === "Choice" && Array.join(type.values, "|").length <= 18;

/** The value a flag takes, as its column shows it. */
const valueOf = (flag: CommandSpec.Flag) => {
  const override = builtIns[flag.name];
  if (flag.scope._tag === "Global" && override !== undefined) return override.value ?? "";
  if (flag.type._tag === "Boolean") return "";
  if (flag.metavar !== undefined) return String.startsWith(flag.metavar, "<") ? flag.metavar : `<${flag.metavar}>`;
  switch (flag.type._tag) {
    case "Choice":
      return inlineChoices(flag.type) ? `<${Array.join(flag.type.values, "|")}>` : `<${flag.name}>`;
    case "Int":
      return "<n>";
    case "Finite":
      return "<number>";
    case "Path":
    case "FileText":
    case "FileParse":
    case "FileSchema":
      return "<file>";
    default:
      return "<string>";
  }
};

/** `-t, --target <string>`, long names under long names when a flag has no short one. */
export const flagColumn = ({ flag, aligned = false }: { readonly flag: CommandSpec.Flag; readonly aligned?: boolean }) => {
  const short = Array.filter(flag.aliases, (alias) => alias.length === 1);
  const long = Array.filter(flag.aliases, (alias) => alias.length > 1);
  const names = Array.join([...Array.map(short, (alias) => `-${alias}`), `--${flag.name}`, ...Array.map(long, (alias) => `--${alias}`)], ", ");
  const value = valueOf(flag);
  return `${short.length === 0 && aligned ? "    " : ""}${names}${value === "" ? "" : ` ${value}`}`;
};

/** A flag's description, the built-in ones in `mk`'s words. */
export const flagDescription = (flag: CommandSpec.Flag) => {
  const override = builtIns[flag.name];
  return flag.scope._tag === "Global" && override !== undefined ? override.description : flag.description ?? "";
};

const flagText = (flag: CommandSpec.Flag) => ({
  description: flagDescription(flag),
  known: flag.scope._tag === "Global" && builtIns[flag.name] !== undefined ? "" : facts(flag),
});

/** The help's layout for one audience. */
interface Layout {
  readonly audience: Audience;
  readonly style: ReturnType<typeof styles>;
  /** Where text wraps; an agent's help is not wrapped, so no URL or command breaks. */
  readonly columns: number;
}

const layoutOf = (output: Printing): Layout => ({
  audience: output.audience,
  style: styles(output.color),
  columns: output.audience === "agent" ? Number.MAX_SAFE_INTEGER : Math.min(output.width, 100),
});

/** Name and text rows, the text wrapped beside the names, or below one too wide to leave room. */
const rows = (
  layout: Layout,
  entries: ReadonlyArray<readonly [name: string, text: string, known?: string]>,
  options: { readonly widest?: number; readonly cap?: number } = {},
) => {
  const indent = 2;
  const column = Math.min(options.widest ?? Math.max(0, ...Array.map(entries, ([name]) => width(name))), options.cap ?? 30);
  const at = indent + column + 3;
  return Array.flatMap(entries, ([name, text, known]) => {
    const extra = known === undefined || known === "" ? "" : known;
    const body = extra === "" ? text : text === "" ? extra : `${text} ${extra}`;
    const styled = (line: string) => (extra === "" ? line : String.replace(line, extra, layout.style.dim(extra)));
    const lead = `${spaces(indent)}${layout.style.green(name)}`;
    if (width(name) > column) {
      const lines = body === "" ? [] : wrap({ text: body, columns: layout.columns, indent: at });
      return [lead, ...Array.map(lines, (line, index) => styled(index === 0 ? `${spaces(at)}${line}` : line))];
    }
    const [first = "", ...rest] = wrap({ text: body, columns: layout.columns, indent: at });
    return [String.trimEnd(`${lead}${spaces(at - indent - width(name))}${styled(first)}`), ...Array.map(rest, styled)];
  });
};

/** A heading: bold for a person at a terminal. */
const heading = (layout: Layout, title: string) => layout.style.bold(title);

/** Paragraphs, blank lines between, each wrapped. */
const paragraphs = (layout: Layout, text: string, indent = 0) =>
  Array.join(Array.map(String.split(text, "\n\n"), (paragraph) =>
    Array.join(Array.map(wrap({ text: String.replaceAll(paragraph, "\n", " "), columns: layout.columns - indent }), (line) => `${spaces(indent)}${line}`), "\n")), "\n\n");

/** `mk dev` for the help: `mk` stands for `minekube`, which the usage of Effect names. */
const named = (path: ReadonlyArray<string>) => Array.join(["mk", ...Array.drop(path, 1)], " ");

/** Effect's usage line as `mk` shows it: `mk` for `minekube`, `<command>` for `<subcommand>`. */
const usageOf = (usage: string) => String.replace(`mk ${Array.join(Array.drop(String.split(usage, " "), 1), " ")}`, "<subcommand>", "<command>");

/** A command's one line in a list: its summary, else its description's first sentence. */
export const summaryOf = (entry: { readonly shortDescription: string | undefined; readonly description: string | undefined }) =>
  entry.shortDescription ?? String.split(entry.description ?? "", /(?<=\.)\s/)[0] ?? "";

/** A command's name with its alias, as a list shows it: `list, ls`. */
const nameOf = (sub: { readonly name: string; readonly alias: string | undefined }) => (sub.alias === undefined ? sub.name : `${sub.name}, ${sub.alias}`);

const flagRows = (layout: Layout, flags: ReadonlyArray<CommandSpec.Flag>) => {
  const aligned = Array.some(flags, (flag) => Array.some(flag.aliases, (alias) => alias.length === 1));
  return rows(layout, Array.map(flags, (flag) => {
    const { description, known } = flagText(flag);
    return [flagColumn({ flag, aligned }), description, known] as const;
  }));
};

const visible = (flags: ReadonlyArray<CommandSpec.Flag>) => Array.filter(flags, (flag) => !flag.hidden);

const section = (layout: Layout, title: string, lines: ReadonlyArray<string>) => (lines.length === 0 ? [] : [heading(layout, title), ...lines, ""]);

const examplesOf = (layout: Layout, examples: ReadonlyArray<Command.Command.Example>) =>
  Array.flatMap(examples, (example, index) => [
    ...(index > 0 && example.description !== undefined ? [""] : []),
    ...(example.description === undefined ? [] : Array.map(wrap({ text: `# ${example.description}`, columns: layout.columns, indent: 4 }), (line, at) => layout.style.dim(at === 0 ? `  ${line}` : line))),
    `  ${layout.style.cyan(example.command)}`,
  ]);

/** The help of `mk` itself: the commands by group, the flags, and how to start. */
const rootHelp = (layout: Layout, root: Command.Command.Any, spec: CommandSpec.Spec) => {
  const agent = layout.audience === "agent";
  const listed = Array.filter(spec.subcommands, (sub) => !sub.unlisted);
  const groups = Array.dedupe(Array.map(listed, (sub) => sub.group ?? "Commands"));
  // An agent sees every command at once, subcommands too, so it never has to ask for a list again.
  const entries = (sub: CommandSpec.Subcommand): ReadonlyArray<readonly [string, string]> => {
    const own = [[nameOf(sub), summaryOf(sub)] as const];
    if (!agent) return own;
    const below = Option.match(CommandSpec.resolve(root, [...spec.path, sub.name], { builtIns: builtInFlags("agent") }), { onNone: () => [], onSome: (child) => child.subcommands });
    return [...own, ...Array.map(Array.filter(below, (child) => !child.unlisted), (child) => [`${sub.name} ${nameOf(child)}`, summaryOf(child)] as const)];
  };
  // One column for the commands of every group, so they line up down the page.
  const commandColumn = Math.max(0, ...Array.map(Array.flatMap(listed, entries), ([name]) => width(name)));
  const globals = visible(spec.flags);
  const shownFlags = agent ? globals : Array.filter(globals, (flag) => !rare.includes(flag.name));
  const rareFlags = agent ? [] : Array.flatMap(rare, (name) => Array.filter(globals, (flag) => flag.name === name));
  return Array.join([
    paragraphs(layout, spec.description ?? ""),
    "",
    heading(layout, "USAGE"),
    `  ${layout.style.cyan("mk <command> [flags]")}${agent ? "  (mk is short for minekube)" : ""}`,
    "",
    ...Array.flatMap(groups, (group) => section(layout, String.toUpperCase(group), rows(layout, Array.flatMap(Array.filter(listed, (sub) => (sub.group ?? "Commands") === group), entries), { widest: commandColumn }))),
    ...section(layout, "FLAGS", flagRows(layout, shownFlags)),
    ...(rareFlags.length === 0 ? [] : [...wrap({ text: `Also: ${Array.join(Array.map(rareFlags, (flag) => flagColumn({ flag })), ", ")}.`, columns: layout.columns, indent: 2 }), ""]),
    ...(agent ? section(layout, "ENVIRONMENT", rows(layout, Array.map(environment, ([variable, what]) => [variable, String.replaceAll(what, "`", "")] as const))) : []),
    ...section(layout, "GET STARTED", rows(layout, Array.map(spec.examples, (example) => [example.command, example.description ?? ""] as const), { cap: 40 })),
    "Run mk <command> --help for its flags and examples.",
    `Docs: ${docsUrl([])}`,
  ], "\n");
};

/** The help of one command: what it does, how to call it, its arguments, flags and examples. */
const commandHelp = (layout: Layout, spec: CommandSpec.Spec, doc: HelpDoc.HelpDoc) => {
  const agent = layout.audience === "agent";
  const own = visible(Array.filter(spec.flags, (flag) => flag.scope._tag !== "Global"));
  const globals = visible(Array.filter(spec.flags, (flag) => flag.scope._tag === "Global"));
  const subcommands = Array.filter(spec.subcommands, (sub) => !sub.unlisted);
  const usage = usageOf(doc.usage);
  const args = Array.map(spec.arguments, (arg) => {
    const known = facts(arg);
    return [`<${arg.name}>`, arg.description ?? "", known] as const;
  });
  return Array.join([
    paragraphs(layout, spec.description ?? spec.shortDescription ?? ""),
    "",
    heading(layout, "USAGE"),
    `  ${layout.style.cyan(usage)}`,
    "",
    ...section(layout, "COMMANDS", rows(layout, Array.map(subcommands, (sub) => [nameOf(sub), summaryOf(sub)] as const))),
    ...section(layout, "ARGUMENTS", rows(layout, args)),
    ...section(layout, "FLAGS", flagRows(layout, own)),
    ...section(layout, "EXAMPLES", examplesOf(layout, spec.examples)),
    ...(agent
      ? [...section(layout, "GLOBAL FLAGS", flagRows(layout, globals)), `Docs: ${docsUrl(Array.drop(spec.path, 1))}`]
      : [
        ...(subcommands.length > 0 ? [`Run ${named(spec.path)} <command> --help for a command's flags.`] : []),
        "Global flags: mk --help",
        `Docs: ${docsUrl(Array.drop(spec.path, 1))}`,
      ]),
  ], "\n");
};

/** What renders `mk`'s help and errors: the command tree, and how to print for its audience. */
export interface Printer {
  readonly command: Command.Command.Any;
  readonly output: Printing;
}

/** The help of the command `doc` describes, in `command`'s tree. */
const render = ({ command, output }: Printer, doc: HelpDoc.HelpDoc) => {
  const layout = layoutOf(output);
  const path = doc.commandPath ?? [command.name];
  const spec = CommandSpec.resolve(command, path, { builtIns: builtInFlags(output.audience) });
  if (Option.isNone(spec)) return CliOutput.defaultFormatter({ colors: output.color }).formatHelpDoc(doc);
  return path.length === 1 ? rootHelp(layout, command, spec.value) : commandHelp(layout, spec.value, doc);
};

/** An error as `mk` prints it: `Error:` and the message, its later lines as they are. */
export const errorLine = (output: Printing) => (message: string) => `${styles(output.color).red(styles(output.color).bold("Error:"))} ${message}`;

/** Effect's help, errors and version output, as `mk` prints them. */
export const formatter = (printer: Printer): CliOutput.Formatter => ({
  formatHelpDoc: (doc) => render(printer, doc),
  formatCliError: (error) => error.message,
  formatError: (error) => error.pipe(errorText, errorLine(printer.output)),
  formatErrors: (errors) => Array.join(Array.map(errors, (error) => error.pipe(errorText, errorLine(printer.output))), "\n"),
  formatVersion: (name, version) => `${name} ${version}`,
});

/** Whether the command at `path` has commands of its own. */
const hasCommands = (command: Command.Command.Any, path: ReadonlyArray<string>) =>
  Option.exists(CommandSpec.resolve(command, path), (spec) => spec.subcommands.length > 0);

/** A wrong command line's error on one line, with what was meant: Effect's own puts the suggestions in a block. */
export const errorText = (error: { readonly message: string; readonly suggestions?: ReadonlyArray<string> }) => {
  const first = String.split(error.message, "\n\n")[0] ?? error.message;
  const suggestions = error.suggestions ?? [];
  return suggestions.length === 0 ? error.message : `${String.trimEnd(first)}. Did you mean ${Array.join(suggestions, " or ")}?`;
};

/**
 * Where help, version and a wrong command line go: help and version to standard output; a wrong command line as its
 * error, the usage and where to read more, on standard error, without the whole help in between.
 */
export const presenter = (printer: Printer): CliOutput.Presenter => ({
  present: (event) => {
    const format = formatter(printer);
    switch (event._tag) {
      case "Help":
        return Console.log(format.formatHelpDoc(event.helpDoc));
      case "Version":
        return Console.log(format.formatVersion(event.name, event.version));
      case "InvalidInvocation": {
        const path = named(event.commandPath);
        const usage = usageOf(event.helpDoc.usage);
        return Console.error(Array.join([
          format.formatErrors(event.errors),
          `Usage: ${usage}`,
          `Run ${path} --help for its ${event.commandPath.length === 1 ? "flags and commands" : hasCommands(printer.command, event.commandPath) ? "commands" : "flags"}.`,
        ], "\n"));
      }
    }
  },
});

