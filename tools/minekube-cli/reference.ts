#!/usr/bin/env bun
// Writes the website's CLI reference (`apps/website/src/content/docs/cli/index.mdx`) from the commands themselves:
// every command's description, usage, arguments and flags as `mk <command> --help` shows them. CI runs it and
// fails when the page differs, so the reference never drifts from the CLI. Run it after changing a command.
import { BunRuntime, BunServices, BunSocket } from "@effect/platform-bun";
import { Array, Effect, Layer, Option, Path, FileSystem, Ref, String } from "effect";
import { CliOutput, Command, CommandSpec, type HelpDoc } from "effect/cli";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { defaults } from "@minekube/vite/DevSlot";
import { command } from "./commands.ts";
import { environment, factsOf, flagColumn, flagDescription, summaryOf } from "./help.ts";
import { RootCommand } from "./completions.ts";

interface Documented {
  readonly path: ReadonlyArray<string>;
  readonly doc: HelpDoc.HelpDoc;
  readonly spec: CommandSpec.Spec;
}

/** The help of `mk <path>`, as the CLI presents it for `--help`, without printing it. */
const helpOf = Effect.fn("helpOf")(function* (path: ReadonlyArray<string>) {
  const shown = yield* Ref.make(Option.none<HelpDoc.HelpDoc>());
  const presenter = CliOutput.layerPresenter({
    present: (event) => event._tag === "Help" ? Ref.set(shown, Option.some(event.helpDoc)) : Effect.void,
  });
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each call presents one command's help, into a Ref of its own.
  yield* Command.runWith(command, { version: "reference" })([...path, "--help"]).pipe(Effect.provide(presenter));
  const doc = yield* Ref.get(shown);
  const spec = CommandSpec.resolve(command, [command.name, ...path]);
  if (Option.isNone(doc) || Option.isNone(spec)) return yield* Effect.die(`mk ${Array.join(path, " ")} --help showed no help`);
  return { doc: doc.value, spec: spec.value };
});

type Help = ReturnType<typeof helpOf>;

/** `mk` and every command under it, depth first in the order the CLI lists them. */
const commandsUnder = (path: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<Documented>, Effect.Error<Help>, Effect.Services<Help>> =>
  Effect.gen(function* () {
    const { doc, spec } = yield* helpOf(path);
    const names = Array.map(Array.filter(spec.subcommands, (sub) => !sub.unlisted), (sub) => sub.name);
    const below = yield* Effect.forEach(names, (name) => commandsUnder([...path, name]), { concurrency: 1 });
    return [{ path, doc, spec }, ...Array.flatten(below)];
  });

/** Text for a Markdown table cell: one line, pipes escaped. */
const cell = (text: string) => String.replaceAll(String.replaceAll(text, "|", "\\|"), "\n", " ");

/** Text for Markdown outside code: `<`, `>` and `{` would read as MDX. */
const prose = (text: string) => String.replaceAll(String.replaceAll(String.replaceAll(text, "{", "\\{"), "<", "&lt;"), ">", "&gt;");

/** ` Default: `.`. Env: `MINEKUBE_API`.`, what a flag or argument does without being given. */
const factsText = (param: CommandSpec.Flag | CommandSpec.Argument) => {
  const facts = factsOf(param);
  return Array.join([
    ...Option.match(facts.choices, { onNone: () => [], onSome: (values) => [`One of ${Array.join(Array.map(values, (value) => `\`${value}\``), ", ")}.`] }),
    ...Option.match(facts.default, { onNone: () => [], onSome: (value) => [`Default: \`${value}\`.`] }),
    ...Option.match(facts.env, { onNone: () => [], onSome: (variable) => [`Env: \`${variable}\`.`] }),
    ...(facts.repeatable ? ["Repeatable."] : []),
  ], " ");
};

const withFacts = (text: string, facts: string) => Array.join(Array.filter([prose(text), facts], (part) => part !== ""), " ");

const flagsTable = (flags: ReadonlyArray<CommandSpec.Flag>) =>
  flags.length === 0 ? [] : [
    "| Flag | Does |",
    "| --- | --- |",
    ...Array.map(flags, (flag) => `| ${cell(`\`${flagColumn({ flag })}\``)} | ${cell(withFacts(flagDescription(flag), flag.scope._tag === "Global" ? "" : factsText(flag)))}${flag.required ? " Required." : ""} |`),
    "",
  ];

const argsTable = (args: ReadonlyArray<CommandSpec.Argument>) =>
  args.length === 0 ? [] : [
    "| Argument | Is |",
    "| --- | --- |",
    ...Array.map(args, (arg) => `| \`<${arg.name}>\` | ${cell(withFacts(arg.description ?? "", factsText(arg)))}${arg.required ? "" : " Optional."} |`),
    "",
  ];

const examples = (spec: CommandSpec.Spec) =>
  spec.examples.length === 0 ? [] : [
    "```sh",
    ...Array.flatMap(spec.examples, (example, index) => [
      ...(index > 0 ? [""] : []),
      ...(example.description === undefined ? [] : [`# ${example.description}`]),
      example.command,
    ]),
    "```",
    "",
  ];

const section = ({ path, doc, spec }: Documented) => [
  `${path.length === 1 ? "##" : "###"} \`mk ${Array.join(path, " ")}\``,
  "",
  ...(spec.alias === undefined ? [] : [`Alias: \`mk ${Array.join([...Array.dropRight(path, 1), spec.alias], " ")}\``, ""]),
  "```sh",
  String.replace(doc.usage, "<subcommand>", "<command>"),
  "```",
  "",
  ...Array.map(String.split(spec.description ?? "", "\n\n"), (paragraph) => `${prose(paragraph)}\n`),
  ...argsTable(spec.arguments),
  ...flagsTable(Array.filter(spec.flags, (flag) => flag.scope._tag !== "Global" && !flag.hidden)),
  ...examples(spec),
];

/** Facts no command's help holds: where the CLI listens. */
const { server, devtools, daemon, api, control, relay, irohRelay, network } = defaults;
const ports = [
  [`${server.port}`, `The dev server (\`mk server\`), RCON on ${server.rconPort}`],
  [`${devtools}`, "The Effect UI devtools and their MCP server at `/mcp`"],
  [`${daemon}`, "The Minekube daemon (`mk daemon`)"],
  [`${api}`, "The local Minekube API (`mk api`, `--port` for another): the API every command and project uses unless `--api`, `MINEKUBE_API` or `api` in vite.config.ts names another"],
  [`${control}`, "The dev server's profiler endpoint, on 127.0.0.1 only and behind a token; `mk profile` reaches it through the daemon"],
  [`${relay}`, "The local relay (`mk relay`), where its players join"],
  [`${irohRelay}`, "The iroh relay server inside the local relay, which connectors reach it through"],
  [`${network.relay}`, "The dev network's relay, where players join (`mk server --network`)"],
  [`${network.velocity}`, "The dev network's Velocity"],
  [`${network.lobby.port}, ${network.arena.port}`, `The dev network's \`lobby\` and \`arena\`, RCON on ${network.lobby.rconPort} and ${network.arena.rconPort}`],
] as const;

const page = (all: ReadonlyArray<Documented>) => {
  const root = all[0]!.spec;
  const top = Array.filter(all, ({ path }) => path.length === 1);
  const groups = Array.dedupe(Array.map(root.subcommands, (sub) => sub.group ?? "Commands"));
  return Array.join([
    "---",
    "title: CLI reference",
    "type: reference",
    "sidebar: {label: CLI}",
    `description: "Every command and flag of the Minekube CLI (minekube, or mk): ${Array.join(Array.map(top, ({ path }) => path[0]!), ", ")}, with ports and environment variables."`,
    "---",
    "",
    "{/* Generated by `bun tools/minekube-cli/reference.ts` from the CLI's own commands. Do not edit; change the command and run it. */}",
    "",
    "import {Tabs, TabItem} from '@astrojs/starlight/components'",
    "",
    "The Minekube CLI is `minekube`, and `mk` for short; use `minekube` if `mk` already means something else in your shell. Install it once, which puts both names on your PATH:",
    "",
    '<Tabs syncKey="os">',
    '<TabItem label="macOS and Linux">',
    "",
    "```sh",
    "curl -fsSL https://minekube.com/install | bash",
    "```",
    "",
    "</TabItem>",
    '<TabItem label="Windows">',
    "",
    "```powershell",
    'powershell -c "irm https://minekube.com/install.ps1 | iex"',
    "```",
    "",
    "</TabItem>",
    "</Tabs>",
    "",
    "The installer installs [Bun](https://bun.com), which runs the CLI, if it is missing (and upgrades one too old for it), then the CLI from the newest release once it matches the release's `SHA256SUMS`, and sets up tab completion. Run it again to upgrade. To install a release by its tag, add it: `curl -fsSL https://minekube.com/install | bash -s -- v1.2.3`, or `-Version v1.2.3` on Windows with `& ([scriptblock]::Create((irm https://minekube.com/install.ps1))) -Version v1.2.3`; `MINEKUBE_VERSION` does the same, and `--help` (`-Help`) says what else it takes. Without Bun's bin folder on your PATH, it says the line to add for your shell. A fork's website serves an installer of the fork's own releases: those of the repository GitHub Actions builds the site in, or the https URL `SITE_INSTALLER_RELEASES` names. Or, if you have Bun:",
    "",
    "```sh",
    "bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz",
    "```",
    "",
    "Every file of a release has a build provenance signed by the GitHub Actions run that built it. To check that a download comes from this repository's CI, run `gh attestation verify minekube-cli.tgz --repo minekube/minekube`; the CLI itself checks everything it downloads later against the SHA-256 in its manifest.",
    "",
    "It keeps the dev servers, the Java it runs them on, your sessions and its downloads in `~/.minekube`; `MINEKUBE_HOME` moves it. `mk <command> --help` prints what this page shows.",
    "",
    "**Tab completion:** `mk completions install` completes commands and flags in bash, zsh or fish, from the folder that shell loads completions from on its own, and in PowerShell, from a script next to your profile that the profile loads (the installer sets it up); `mk completions uninstall` removes it.",
    "",
    "**Which Minekube API:** a release talks to the API it was built for, Minekube's. `--api` or `MINEKUBE_API` picks another: `local` for the one `mk api` runs on your machine, `staging`, or a URL. `mk dev` and `mk server` work against the local one.",
    "",
    "In a terminal, `mk` prints in color and asks for what is missing. In a pipe or CI it prints plain text. For a coding agent it prints full detail with no color and never asks: it detects one by `AI_AGENT` or `AGENT` (`0`, `false`, `no` or `off` opt out) or by a marker of a known agent such as `CLAUDECODE` or `CODEX_SANDBOX`; `--output human|agent` or `MK_OUTPUT` decides instead.",
    "",
    ...Array.flatMap(groups, (group) => [
      `**${group}**`,
      "",
      "| Command | Does |",
      "| --- | --- |",
      ...Array.map(Array.filter(top, ({ spec }) => Array.some(root.subcommands, (sub) => sub.name === spec.name && (sub.group ?? "Commands") === group)), ({ path, spec }) =>
        `| [\`${path[0]!}\`](#mk-${path[0]!}) | ${cell(prose(summaryOf(spec)))} |`),
      "",
    ]),
    ...Array.flatMap(Array.drop(all, 1), section),
    "## Global flags",
    "",
    ...flagsTable(Array.filter(root.flags, (flag) => !flag.hidden)),
    "## Ports",
    "",
    "| Port | What |",
    "| --- | --- |",
    ...Array.map(ports, ([port, what]) => `| ${port} | ${what} |`),
    "",
    "## Environment variables",
    "",
    "| Variable | What |",
    "| --- | --- |",
    ...Array.map(environment, ([name, what]) => `| \`${name}\` | ${what} |`),
    "",
  ], "\n");
};

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const all = yield* commandsUnder([]);
  const file = path.join(import.meta.dirname, "../../apps/website/src/content/docs/cli/index.mdx");
  yield* fs.writeFileString(file, page(all));
  yield* Effect.log(`Wrote ${path.relative(process.cwd(), file)}: ${all.length - 1} commands`);
}).pipe(
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the script's entry point, with the services the commands need to be described.
  Effect.provide([
    Digest.layerWebCrypto,
    FetchHttpClient.layer,
    Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
    BunSocket.layerWebSocketConstructor,
  ]),
  Effect.provideService(RootCommand, command),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
