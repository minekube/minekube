/**
 * The shape of the tree, as Effect lays out its own, checked file by file: nothing lives where the graph does not place
 * it, and every file is named as its language and kind say. A pure function from the tracked paths to violations; the
 * test runs it on `git ls-files`, and each block's brief states the same rules.
 */
import { Array, Option, Order, String } from "effect";
import { dual } from "effect/Function";
import type { Architecture } from "./Architecture.ts";
import type { Violation } from "./Laws.ts";

/** Folders outside every block: the graph itself, and each feature's acceptance. */
export const roots = { architecture: "architecture", acceptance: "acceptance" } as const;

/** Where a learning test waits until the block that relies on it is built. */
export const evidence = "architecture/evidence";

/** The language a block's files are written in, from what it runs on. */
export type Language = "typescript" | "rust" | "kotlin";

const pascal = /^[A-Z][A-Za-z0-9]*$/u;
const camel = /^[a-z][A-Za-z0-9]*$/u;
const snake = /^[a-z][a-z0-9_]*$/u;
const folder = /^[a-z0-9][a-z0-9-]*$/u;

/** A block that owns places in the tree, with its language. */
interface Owner {
  readonly id: string;
  readonly at: string;
  readonly language: Language;
}

const owners = (architecture: Architecture): ReadonlyArray<Owner> =>
  Array.flatMap(architecture.entries, ({ id, node }) => {
    if (node._tag !== "Block" || node.at === undefined) return [];
    const language: Language = Array.contains(node.runs, "rust") ? "rust" : Array.contains(node.runs, "jvm") ? "kotlin" : "typescript";
    return Array.map(node.at, (at) => ({ id, at, language }));
  });

const byDepth = Order.mapInput(Order.flip(Order.Number), (owner: Owner) => owner.at.length);

/** The block whose place holds `path` most closely, if any. */
const ownerOf = (architecture: Architecture, path: string): Option.Option<Owner> =>
  Array.head(Array.sort(Array.filter(owners(architecture), (owner) => path === owner.at || String.startsWith(`${owner.at}/`)(path)), byDepth));

/** Files any folder may hold: its briefs, a package's manifests and configs. */
const anywhere = new Set(["AGENTS.md", "CLAUDE.md", "README.md", "package.json", "tsconfig.json", "vitest.config.ts", "Cargo.toml", "build.gradle.kts", "settings.gradle.kts"]);

const split = (path: string) => {
  const parts = String.split(path, "/");
  const name = Array.lastNonEmpty(parts);
  return { folders: Array.dropRight(parts, 1), name, stem: Array.headNonEmpty(String.split(name, ".")) };
};

/** What is wrong with a TypeScript file's place and name, as Effect names its own. */
const typescript = (path: string): Option.Option<string> => {
  const { folders, name, stem } = split(path);
  if (!String.endsWith(".ts")(name)) return Option.none();
  const inTest = Array.contains(folders, "test");
  const inInternal = Array.contains(folders, "internal");
  if (String.endsWith(".test.ts")(name)) {
    if (/^[A-Z][A-Za-z0-9]*\.(story|scene|play)\.test\.ts$/u.test(name)) return Option.none();
    if (inTest && pascal.test(stem)) return Option.none();
    return Option.some("a test is test/<Module>.test.ts, or <Component>.story|scene|play.test.ts beside its component");
  }
  if (inTest) return Option.none();
  if (name === "index.ts" || name === "main.ts") return Option.none();
  if (inInternal) return camel.test(stem) ? Option.none() : Option.some("an internal module is camelCase, as src/internal/effect.ts");
  if (/^[A-Z][A-Za-z0-9]*(\.cases)?\.ts$/u.test(name)) return Option.none();
  return Option.some("a module is PascalCase, one concept per file, as Schema.ts; <Component>.cases.ts holds a component's cases");
};

const rust = (path: string): Option.Option<string> => {
  const { stem, name } = split(path);
  return !String.endsWith(".rs")(name) || snake.test(stem) ? Option.none() : Option.some("a Rust file is snake_case");
};

const kotlin = (path: string): Option.Option<string> => {
  const { stem, name } = split(path);
  return !String.endsWith(".kt")(name) || pascal.test(stem) ? Option.none() : Option.some("a Kotlin file is PascalCase");
};

const nameRules: Record<Language, (path: string) => Option.Option<string>> = { typescript, rust, kotlin };

/**
 * Every violation of the tree's shape among `paths` (tracked files, relative to the root): a file no block places and
 * outside `architecture` and `acceptance`, a folder not in lowercase, a file not named as its language and kind say,
 * an acceptance for no feature.
 */
export const violations: {
  (paths: ReadonlyArray<string>): (architecture: Architecture) => ReadonlyArray<Violation>;
  (architecture: Architecture, paths: ReadonlyArray<string>): ReadonlyArray<Violation>;
} = dual(2, (architecture: Architecture, paths: ReadonlyArray<string>): ReadonlyArray<Violation> =>
  Array.flatMap(paths, (path): ReadonlyArray<Violation> => {
    const { folders, name, stem } = split(path);
    if (folders.length === 0 || String.startsWith(".")(path)) return [];
    const broken = (detail: string): ReadonlyArray<Violation> => [{ law: "layout", subject: path, detail }];
    if (/network/iu.test(path)) return broken("a domain, not a network (the principle networksAreDomains)");
    const badFolder = Array.findFirst(folders, (part) => !folder.test(part) && !String.startsWith(".")(part));
    if (Option.isSome(badFolder)) return broken(`the folder ${badFolder.value} is lowercase, as Effect's are`);
    if (folders[0] === roots.acceptance) {
      const feature = architecture.nodes[String.replace(".test.ts", "")(name)];
      return folders.length === 1 && String.endsWith(".test.ts")(name) && feature?._tag === "Feature" ? [] : broken("an acceptance is acceptance/<feature id>.test.ts");
    }
    if (folders[0] === roots.architecture) {
      if (!String.startsWith(`${evidence}/`)(path)) return Option.match(typescript(path), { onNone: () => [], onSome: broken });
      return String.endsWith(".test.ts")(name) && !pascal.test(stem) ? broken("a learning test is PascalCase, named by what it pins") : [];
    }
    if (anywhere.has(name)) return [];
    return Option.match(ownerOf(architecture, path), {
      onNone: () => broken("no block places it: add the block to the graph first"),
      onSome: (owner) => Option.match(nameRules[owner.language](path), { onNone: () => [], onSome: broken }),
    });
  }));

/** The layout rules for a block's files, for its brief. */
export const rulesFor = (language: Language): ReadonlyArray<string> => {
  switch (language) {
    case "typescript":
      return [
        "Modules are PascalCase files in `src/`, one concept each (`Capability.ts`), imported as namespaces; implementation goes in `src/internal/` in camelCase, closed to importers by `\"./internal/*\": null` in `exports`.",
        "Tests are `it.effect` from `@effect/vitest`: a module's in `test/<Module>.test.ts`; an Effect UI component's beside it as `<Component>.story.test.ts` (update), `.scene.test.ts` (view) and `.play.test.ts` (mounted), its named states in `<Component>.cases.ts`.",
        "A fact about another library this block relies on is a learning test here, named by a finding's `Tested` evidence.",
      ];
    case "rust":
      return ["Files are snake_case; unit tests in a `#[cfg(test)] mod tests` in the file, integration tests in `tests/`."];
    case "kotlin":
      return ["Files are PascalCase; sources in `src/main/kotlin`, tests in `src/test/kotlin`."];
  }
};
