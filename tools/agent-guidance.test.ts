/**
 * Every coding agent loads the same guidance: `AGENTS.md` is the one source, a `CLAUDE.md` beside each only imports
 * it, for Claude Code, and every skill in `.agents/skills` is linked from `.claude/skills`.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array, Effect, FileSystem, Option, Path, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) => Effect.runPromise(Effect.provide(effect, BunServices.layer));

const root = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(import.meta.dirname, "..");
});

/** Every `AGENTS.md` git knows or would add, relative to the root: none in ignored folders such as `node_modules`. */
const agentsFiles = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const listed = yield* spawner.string(
    ChildProcess.make("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "AGENTS.md", "**/AGENTS.md"], { cwd: yield* root }),
  );
  return Array.dedupe(Array.filter(String.split(listed, "\n"), String.isNonEmpty));
});

test("every AGENTS.md has a CLAUDE.md beside it that imports it", () =>
  run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* root;
    const files = yield* agentsFiles;
    expect(files).toContain("AGENTS.md");
    const imports = yield* Effect.forEach(files, (file) => {
      const claude = path.join(base, path.dirname(file), "CLAUDE.md");
      return Effect.map(
        Effect.orElseSucceed(fs.readFileString(claude), () => "(missing)"),
        (content) => [path.join(path.dirname(file), "CLAUDE.md"), String.trim(content)] as const,
      );
    }, { concurrency: "unbounded" });
    expect(Array.filter(imports, ([, content]) => content !== "@AGENTS.md")).toEqual([]);
  })));

test("every skill in .agents/skills is linked from .claude/skills", () =>
  run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* root;
    const skills = path.join(base, ".agents/skills");
    const names = yield* fs.readDirectory(skills);
    expect(names).not.toEqual([]);
    const links = yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const link = path.join(base, ".claude/skills", name);
        const target = yield* Effect.option(fs.readLink(link));
        const resolved = yield* Effect.option(fs.realPath(link));
        const skill = yield* fs.realPath(path.join(skills, name));
        return { name, link: Option.isSome(target), resolves: Option.contains(resolved, skill) };
      }), { concurrency: "unbounded" });
    expect(Array.filter(links, ({ link, resolves }) => !link || !resolves)).toEqual([]);
  })));
