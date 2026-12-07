#!/usr/bin/env bun
// Writes the website's CLI reference (`apps/website/src/content/docs/cli/index.mdx`) from the commands themselves:
// every command's description, usage, arguments and flags as `mk <command> --help` shows them. CI runs it and
// fails when the page differs, so the reference never drifts from the CLI. Run it after changing a command.
import { BunRuntime, BunServices, BunSocket } from "@effect/platform-bun";
import { Array, Effect, Layer, Option, Path, FileSystem, Ref, String } from "effect";
import { CliOutput, Command, type HelpDoc } from "effect/cli";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { defaults, slots } from "@minekube/vite/DevSlot";
import { command } from "./commands.ts";

interface Documented {
  readonly path: ReadonlyArray<string>;
  readonly doc: HelpDoc.HelpDoc;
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
  if (Option.isNone(doc)) return yield* Effect.die(`mk ${Array.join(path, " ")} --help showed no help`);
  return doc.value;
});

type Help = ReturnType<typeof helpOf>;

/** `mk` and every command under it, depth first in the order the CLI lists them. */
const commandsUnder = (path: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<Documented>, Effect.Error<Help>, Effect.Services<Help>> =>
  Effect.gen(function* () {
    const doc = yield* helpOf(path);
    const names = Array.flatMap(doc.subcommands ?? [], (group) => Array.map(group.commands, (sub) => sub.name));
    const below = yield* Effect.forEach(names, (name) => commandsUnder([...path, name]), { concurrency: 1 });
    return [{ path, doc }, ...Array.flatten(below)];
  });

/** Text for a Markdown table cell: one line, pipes escaped. */
const cell = (text: string) => String.replaceAll(String.replaceAll(text, "|", "\\|"), "\n", " ");

/** Text for Markdown outside code: `<`, `>` and `{` would read as MDX. */
const prose = (text: string) => String.replaceAll(String.replaceAll(String.replaceAll(text, "{", "\\{"), "<", "&lt;"), ">", "&gt;");

const flagName = (flag: HelpDoc.FlagDoc) => {
  // A flag with choices already names them in brackets: `<bash|zsh>`.
  const value = flag.type === "boolean" ? "" : String.startsWith(flag.type, "<") ? ` ${flag.type}` : ` <${flag.type}>`;
  return Array.join([`\`--${flag.name}${value}\``, ...Array.map(flag.aliases, (alias) => `\`${alias}\``)], ", ");
};

const flagsTable = (flags: ReadonlyArray<HelpDoc.FlagDoc>) =>
  flags.length === 0 ? [] : [
    "| Flag | Does |",
    "| --- | --- |",
    ...Array.map(flags, (flag) => `| ${cell(flagName(flag))} | ${cell(prose(Option.getOrElse(flag.description, () => "")))}${flag.required ? " Required." : ""} |`),
    "",
  ];

const argsTable = (args: ReadonlyArray<HelpDoc.ArgDoc>) =>
  args.length === 0 ? [] : [
    "| Argument | Is |",
    "| --- | --- |",
    ...Array.map(args, (arg) => `| \`<${arg.name}>\` | ${cell(prose(Option.getOrElse(arg.description, () => "")))}${arg.required ? "" : " Optional."} |`),
    "",
  ];

const section = ({ path, doc }: Documented) => [
  `${path.length === 1 ? "##" : "###"} \`mk ${Array.join(path, " ")}\``,
  "",
  "```sh",
  doc.usage,
  "```",
  "",
  prose(doc.description),
  "",
  ...argsTable(doc.args ?? []),
  ...flagsTable(doc.flags),
];

/** Facts no command's help holds: where the CLI listens, and what it reads from the environment. */
const { server, devtools, daemon, api, relay, irohRelay, network } = defaults;
const ports = [
  [`${server.port}`, `The dev server (\`mk server\`), RCON on ${server.rconPort}`],
  [`${devtools}`, "The Effect UI devtools and their MCP server at `/mcp`"],
  [`${daemon}`, "The Minekube daemon (`mk daemon`)"],
  [`${api}`, "The local Minekube API (`mk api`, `--port` for another): the API every command and project uses unless `--api`, `MINEKUBE_API` or `api` in vite.config.ts names another"],
  [`${relay}`, "The local relay (`mk relay`), where its players join"],
  [`${irohRelay}`, "The iroh relay server inside the local relay, which connectors reach it through"],
  [`${network.relay}`, "The dev network's relay, where players join (`mk server --network`)"],
  [`${network.velocity}`, "The dev network's Velocity"],
  [`${network.lobby.port}, ${network.arena.port}`, `The dev network's \`lobby\` and \`arena\`, RCON on ${network.lobby.rconPort} and ${network.arena.rconPort}`],
] as const;

const environment = [
  ["MINEKUBE_HOME", "Where the CLI keeps the dev servers, Java, its sessions and downloads. Default `~/.minekube`."],
  ["MINEKUBE_DEV_SLOT", `Which dev setup on this machine this is, 0 to ${slots - 1}: slot N moves every port above by N×100 (the dev server, the dev network, the devtools, the daemon, the local API and relay), for a second setup next to the first. Its directories in the Minekube home end in \`-N\` (\`server-N\`, \`network-N\`, \`clients-N\`), and its API keeps its own state. Default 0.`],
  ["MINEKUBE_API", `The Minekube API's URL, instead of \`--api\`; it goes before \`api\` in vite.config.ts. Default \`http://localhost:${api}\`, the local API.`],
  ["MINEKUBE_API_TOKEN", "A token of the API's issuer, to act as its admin instead of as your account (`mk login`). Unneeded at the local API, where `mk` is the admin."],
  ["MINEKUBE_DIST", "Where a release of the CLI downloads its runtimes, SDK packages, relay and local API bundle, instead of the release it came from. Files already in the cache need none."],
  ["MINEKUBE_RELAY", "The relay's URL for `mk share`, instead of `--relay`."],
  ["MINEKUBE_PUBLISH_KEY", "The key the relay was deployed with, for `mk share`."],
] as const;

const page = (all: ReadonlyArray<Documented>) => {
  const root = all[0]!.doc;
  const top = Array.filter(all, ({ path }) => path.length === 1);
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
    "The Minekube CLI is `minekube`, and `mk` for short; use `minekube` if `mk` already means something else in your shell. Install it once from the Minekube distribution, which puts both names on your PATH:",
    "",
    "```sh",
    "bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz",
    "```",
    "",
    "Every file of a release has a build provenance signed by the GitHub Actions run that built it. To check that a download comes from this repository's CI, run `gh attestation verify minekube-cli.tgz --repo minekube/minekube`; the CLI itself checks everything it downloads later against the SHA-256 in its manifest.",
    "",
    "It keeps the dev servers, the Java it runs them on, your sessions and its downloads in `~/.minekube`; `MINEKUBE_HOME` moves it. `mk <command> --help` prints what this page shows.",
    "",
    "| Command | Does |",
    "| --- | --- |",
    ...Array.map(top, ({ path, doc }) => `| [\`${path[0]!}\`](#mk-${path[0]!}) | ${cell(prose(doc.description))} |`),
    "",
    ...Array.flatMap(Array.drop(all, 1), section),
    "## Global flags",
    "",
    ...flagsTable(root.globalFlags ?? []),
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
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
