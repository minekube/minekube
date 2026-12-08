/**
 * What a deploy needs before it can go, where the project cannot say it yet: a target in `vite.config.ts`, or the
 * network a target names. `deployPlan` refuses with `NeedsSetup` (or `NeedsChoice` among several targets), and the
 * full-screen view of `mk dev` shows it as a panel that offers the fix: the account's networks or a new one, and the
 * change to `vite.config.ts` as a diff, before `writeTarget` writes it.
 */
import { Array, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import * as Project from "./project.ts";
import { projectName } from "./scaffold.ts";

/** The page of the docs about deploying, which every refusal of a deploy links. */
export const deployDocs = "https://minekube.com/games/deploy";

/** The target `mk dev` writes for a project without one: every server of the network. */
export const firstTarget = { name: "prod", selector: "*" } as const;

/**
 * Why a deploy cannot go yet, and what the panel offers: `noTarget`, vite.config.ts names none; `noNetwork`, the
 * target's network does not exist at the API; `notYours`, it belongs to another account (`reason` says so); `loggedOut`,
 * mk has no session at the API to list or create networks with.
 */
export const Setup = Schema.Struct({
  why: Schema.Literals(["noTarget", "noNetwork", "notYours", "loggedOut"]),
  /** The API the project deploys to. */
  api: Schema.String,
  /** The target the fix writes or deploys: `prod` for a project without one. */
  target: Schema.String,
  /** The network the target names, for `noNetwork` and `notYours`. */
  network: Schema.NullOr(Schema.String),
  /** The networks the account owns, to deploy to. */
  owned: Schema.Array(Schema.String),
  /** A network to create, named after the project, where the account may create one; else none. */
  create: Schema.NullOr(Schema.String),
  /** The API's own words, for `notYours`. */
  reason: Schema.NullOr(Schema.String),
  /** `vite.config.ts` as it is, for the diff. */
  source: Schema.String,
});
export type Setup = typeof Setup.Type;

/** A target among several, as the panel lists it: its name and the servers it picks. */
export const Choice = Schema.Struct({ name: Schema.String, where: Schema.String });
export type Choice = typeof Choice.Type;

/** A deploy cannot go until the project or the account has what `setup` says. */
export class NeedsSetup extends Schema.TaggedError<NeedsSetup, { readonly brand: unique symbol }>()("NeedsSetup", { setup: Setup }) {
  override get message() {
    return this.setup.why === "noTarget"
      ? `vite.config.ts names no target to deploy to: see ${deployDocs}`
      : this.setup.why === "loggedOut"
      ? `mk is not logged in at ${this.setup.api}: mk login, then deploy again`
      : this.setup.reason ?? `${this.setup.network ?? "The target's network"} does not exist: see ${deployDocs}`;
  }
}

/** `vite.config.ts` has several targets and the deploy named none: one of `targets`. */
export class NeedsChoice extends Schema.TaggedError<NeedsChoice, { readonly brand: unique symbol }>()("NeedsChoice", { targets: Schema.Array(Choice) }) {
  override get message() {
    return `vite.config.ts has the targets ${Array.join(Array.map(this.targets, ({ name }) => name), ", ")}: name one`;
  }
}

/** `text` as a string literal of TypeScript, in double quotes. */
const quoted = (text: string) => `"${String.replace(/["\\]/gu, "\\$&")(text)}"`;

/** A target as `vite.config.ts` names it. */
export interface NewTarget {
  readonly name: string;
  readonly network: string;
  readonly selector: string;
}

/** The lines of a target in `targets`, at `indent`. */
const targetLines = (indent: string, target: NewTarget) => [
  `${indent}targets: {`,
  `${indent}  ${target.name}: { network: ${quoted(target.network)}, selector: ${quoted(target.selector)} },`,
  `${indent}},`,
];

/** The index of the first of `lines` from `from` on that `test` passes. */
const indexFrom = (lines: ReadonlyArray<string>, from: number, test: (line: string) => boolean): Option.Option<number> =>
  Option.map(Array.findFirstIndex(lines.slice(from), test), (index) => index + from);

/**
 * `source` with the target in `minekube()`: in place of the commented `targets` that `mk init` writes, else as the
 * first field of `minekube({`. None where it already names `targets`, or has no `minekube({` to put it in.
 */
export const withTarget = ({ source, target }: { readonly source: string; readonly target: NewTarget }): Option.Option<string> => {
  const lines: ReadonlyArray<string> = String.split("\n")(source);
  if (Array.some(lines, (line) => /^\s*targets\s*:/u.test(line))) return Option.none();
  const commented = indexFrom(lines, 0, (line) => /^\s*\/\/\s*targets\s*:\s*\{\s*$/u.test(line));
  if (Option.isSome(commented)) {
    const start = commented.value;
    const indent = /^(\s*)/u.exec(lines[start] ?? "")?.[1] ?? "";
    const closing = indexFrom(lines, start + 1, (line) => /^\s*\/\/\s*\},?\s*$/u.test(line));
    if (Option.isSome(closing)) {
      return Option.some(Array.join([...lines.slice(0, start), ...targetLines(indent, target), ...lines.slice(closing.value + 1)], "\n"));
    }
  }
  const opening = indexFrom(lines, 0, (line) => /\bminekube\(\{\s*$/u.test(line));
  if (Option.isNone(opening)) return Option.none();
  const next = Array.findFirst(lines.slice(opening.value + 1), (line) => String.trim(line) !== "");
  const indent = Option.getOrElse(Option.map(next, (line) => /^(\s*)/u.exec(line)?.[1] ?? ""), () => "      ");
  return Option.some(Array.join([...lines.slice(0, opening.value + 1), ...targetLines(indent, target), ...lines.slice(opening.value + 1)], "\n"));
};

/** The network `mk` offers to create for the project in `folder`: named after it, as `mk init` names the project. */
export const networkNameOf = (folder: string): string => {
  const name = projectName(folder);
  return name === "" ? "my-game" : name;
};

/** A line of a diff: kept (` `), removed (`-`) or added (`+`), or `…` for kept lines left out. */
export interface DiffLine {
  readonly mark: " " | "-" | "+" | "…";
  readonly text: string;
}

/** What changed from `before` to `after`, as one hunk with up to `context` kept lines around it. */
export const diffLines = ({ before, after, context = 2 }: { readonly before: string; readonly after: string; readonly context?: number }): ReadonlyArray<DiffLine> => {
  const a: ReadonlyArray<string> = String.split("\n")(before);
  const b: ReadonlyArray<string> = String.split("\n")(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const from = Math.max(0, head - context);
  const kept = (lines: ReadonlyArray<string>): ReadonlyArray<DiffLine> => Array.map(lines, (text) => ({ mark: " ", text }));
  return [
    ...(from > 0 ? [{ mark: "…" as const, text: "" }] : []),
    ...kept(a.slice(from, head)),
    ...Array.map(a.slice(head, a.length - tail), (text): DiffLine => ({ mark: "-", text })),
    ...Array.map(b.slice(head, b.length - tail), (text): DiffLine => ({ mark: "+", text })),
    ...kept(a.slice(a.length - tail, Math.min(a.length, a.length - tail + context))),
    ...(a.length - tail + context < a.length ? [{ mark: "…" as const, text: "" }] : []),
  ];
};

class TargetNotWritten extends Schema.TaggedError<TargetNotWritten, { readonly brand: unique symbol }>()("TargetNotWritten", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/**
 * Writes the target into the project's `vite.config.ts`, as `withTarget` does, and reads the configuration back: where
 * it does not then name the target, the file goes back as it was and this fails, saying what to add by hand.
 */
export const writeTarget = Effect.fn("writeTarget")(function* (root: string, target: NewTarget) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(path.resolve(root), "vite.config.ts");
  const before = yield* fs.readFileString(file);
  const byHand = `add targets: { ${target.name}: { network: "${target.network}", selector: "${target.selector}" } } to minekube() in vite.config.ts`;
  const after = withTarget({ source: before, target });
  if (Option.isNone(after)) return yield* TargetNotWritten.make({ reason: `mk found no place for the target: ${byHand}` });
  yield* fs.writeFileString(file, after.value);
  const read = yield* Effect.result(Project.config(root));
  if (read._tag === "Success" && read.success.targets?.[target.name]?.network === target.network) return;
  yield* fs.writeFileString(file, before);
  return yield* TargetNotWritten.make({ reason: `vite.config.ts did not read back with the target, so it is as it was: ${byHand}` });
});

/** A network the setup panel offers: one the account owns, or one to create. */
export interface SetupOption {
  readonly network: string;
  readonly create: boolean;
}

/** What the panel for `setup` offers to deploy to, the account's own networks first; none where only the docs help. */
export const setupOptions = (setup: Setup): ReadonlyArray<SetupOption> => {
  const create = setup.create === null ? [] : [{ network: setup.create, create: true }];
  if (setup.why === "noTarget") return [...Array.map(setup.owned, (network) => ({ network, create: false })), ...create];
  return setup.why === "noNetwork" ? create : [];
};
