/**
 * Checks the generated LLM routes after every build (`bun run build`): /llms.txt, /llms-full.txt and the per-page
 * Markdown twins exist, carry the words people look for, leave out what src/plugins/llms.ts excludes, and every
 * generated Markdown heading keeps the space after its hashes.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Config, Console, Effect, FileSystem, Option, Schema, String } from "effect";
import { matches } from "../src/text.ts";
import { CheckFailed, dist } from "./Check.ts";

const read = Effect.fn(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(`${dist}/${path}`))) return yield* CheckFailed.make({ message: `Missing generated LLM route: ${path}` });
  return yield* fs.readFileString(`${dist}/${path}`);
});

// Where the build links its own pages: staging.minekube.com in a staging build (src/plugins/llms.ts).
const origin = Effect.runSync(Effect.gen(function* () {
  const stage = yield* Config.schema(Schema.Literals(["prod", "staging"]), "WEBSITE_STAGE").pipe(Config.withDefault("prod"));
  return stage === "staging" ? "https://staging.minekube.com" : "https://minekube.com";
}));

const required: readonly (readonly [string, readonly string[]])[] = [
  ["llms.txt", ["# Minekube", "## Connect", "## Networks", "## Games", `${origin}/connect/joining.md`, `${origin}/games/quick-start.md`, `${origin}/networks/get-started.md`]],
  ["llms-full.txt", ["## Who Can Join", "## Allowing Offline Java on an Endpoint"]],
  ["connect/joining.md", ["Stable native Bedrock/XUID-derived profile", "Bedrock client without valid Microsoft/Xbox authentication"]],
  ["connect/bedrock.md", ["without owning or linking Java Edition", "stable profile derived from the verified Bedrock XUID"]],
  ["connect/offline-mode.md", ["cracked.minekube.com", "allowOfflineModePlayers: true"]],
  ["games.md", ["# Minekube Games: Change your game while you play", "## Start in three commands", "curl -fsSL https://minekube.com/install | bash", "irm https://minekube.com/install.ps1 | iex", "mk init my-game", "## How it works"]],
  ["games/overview.md", ["# Minekube Games overview", "> Diagram: You or your coding agent save src/game.ts", `[Quick start](${origin}/games/quick-start)`]],
  ["cloud/clusters/network.md", ["# Host your network", "akua clusters get-credentials"]],
  // the directory of products, as /products/ shows it
  ["products.md", ["# Products", "## Connect", "## Platform", `- [Networks](${origin}/networks/) (Preview): `, `- [CLI](${origin}/cli/): `]],
];

/** The first line of `content` with a heading that has no space after its hashes, outside code fences. */
const headingWithoutSpace = (content: string) => {
  let fence: string | undefined = undefined;
  const lines = String.split(content, "\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const marker = Option.getOrUndefined(Option.flatMap(String.match(/^\s*(`{3,}|~{3,})/)(line), (match) => Option.fromUndefinedOr(match[1])));
    if (marker !== undefined && (fence === undefined || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence === undefined ? marker : undefined;
    } else if (fence === undefined && /^#{1,6}[^#\s]/.test(line)) {
      return Option.some(`${i + 1} has a heading without a space after its hashes: ${line}`);
    }
  }
  return Option.none();
};

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  for (const [file, expected] of required) {
    const content = yield* read(file);
    for (const text of expected) {
      if (!String.includes(text)(content)) return yield* CheckFailed.make({ message: `${file} is missing generated LLM content: ${text}` });
    }
    if (String.includes("<!--@include:")(content)) return yield* CheckFailed.make({ message: `${file} contains unexpected generated LLM content: <!--@include:` });
  }

  const index = yield* read("llms.txt");
  for (const excluded of ["/changelog/2026-", "/connect/downloads.md", "/connect/includes/"]) {
    if (String.includes(excluded)(index)) return yield* CheckFailed.make({ message: `llms.txt contains unexpected generated LLM content: ${excluded}` });
  }
  for (const [, path] of matches(/\(https:\/\/connect\.minekube\.com(\/[^)#?]+\.md)/g)(index)) {
    if (path !== undefined && !(yield* fs.exists(`${dist}${path}`))) {
      return yield* CheckFailed.make({ message: `llms.txt points to a missing generated Markdown route: ${path}` });
    }
  }

  // Every generated page and Markdown file: no `data-icon` placeholder survives (the icon fill in
  // src/plugins/markdown.ts missed it), and a Markdown heading keeps the space after its hashes.
  const files = yield* fs.readDirectory(dist, { recursive: true });
  const outputs = Array.filter(files, (file) => /\.(md|html)$/.test(file) || file === "llms-full.txt");
  for (const file of outputs) {
    const content = yield* fs.readFileString(`${dist}/${file}`);
    if (String.includes("data-icon=")(content)) return yield* CheckFailed.make({ message: `${file} contains an unfilled data-icon placeholder` });
    if (String.endsWith(".html")(file)) continue;
    const heading = headingWithoutSpace(content);
    if (Option.isSome(heading)) return yield* CheckFailed.make({ message: `${file}:${heading.value}` });
  }
  yield* Console.log("Generated LLM routes passed.");
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
