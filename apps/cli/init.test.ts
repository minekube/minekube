/**
 * `mk init` makes a new project a git repository: only one git says is in none, only where git is there, and never
 * one GIT_DIR or GIT_WORK_TREE point elsewhere.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { initGitRepository } from "./init.ts";

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

/**
 * A project folder in a temporary folder of its own, `root`, and git's environment for it: with GIT_CEILING_DIRECTORIES
 * at the folder above `root`, git looks for a repository no further up than `root`, wherever the temporary folder is.
 */
const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-init-git-" }).pipe(Effect.flatMap(fs.realPath));
  const project = path.join(root, "project");
  yield* fs.makeDirectory(project);
  // oxlint-disable-next-line effecttsgo/process-env -- git gets the test's environment, as mk's would.
  const environment = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(root) };
  return { fs, path, root, project, environment };
});

const gitInit = (cwd: string) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) => spawner.exitCode(ChildProcess.make("git", ["init", "--quiet"], { cwd, stdin: "ignore" })));

describe("mk init and git", () => {
  test("makes a project outside a repository one", () =>
    run(Effect.gen(function* () {
      const { fs, path, project, environment } = yield* folder;
      const made = yield* initGitRepository({ directory: project, environment });
      const repository = yield* fs.exists(path.join(project, ".git"));
      expect([made, repository]).toEqual([true, true]);
    })));

  test("leaves a project inside a repository as it is", () =>
    run(Effect.gen(function* () {
      const { fs, path, root, project, environment } = yield* folder;
      const around = yield* gitInit(root);
      const made = yield* initGitRepository({ directory: project, environment });
      const repository = yield* fs.exists(path.join(project, ".git"));
      expect([around, made, repository]).toEqual([ChildProcessSpawner.ExitCode(0), false, false]);
    })));

  test("asks git about the project's own folder, whatever GIT_DIR and GIT_WORK_TREE say", () =>
    run(Effect.gen(function* () {
      const { fs, path, root, project, environment } = yield* folder;
      const elsewhere = path.join(root, "elsewhere");
      yield* fs.makeDirectory(elsewhere);
      const other = yield* gitInit(elsewhere);
      const made = yield* initGitRepository({ directory: project, environment: { ...environment, GIT_DIR: path.join(elsewhere, ".git"), GIT_WORK_TREE: elsewhere } });
      const repository = yield* fs.exists(path.join(project, ".git"));
      expect([other, made, repository]).toEqual([ChildProcessSpawner.ExitCode(0), true, true]);
    })));

  test("leaves a project git does not trust, or any answer but 'not a git repository', as it is", () =>
    run(Effect.gen(function* () {
      const { fs, path, root, project, environment } = yield* folder;
      // A git that says what git says of a repository another user owns, and notes any init.
      const git = path.join(root, "git");
      const inits = path.join(root, "inits");
      yield* fs.writeFileString(git, `#!/bin/sh
if [ "$1" = init ]; then echo init >>"${inits}"; exit 0; fi
echo "fatal: detected dubious ownership in repository at '${root}'" >&2
exit 128
`, { mode: 0o755 });
      const made = yield* initGitRepository({ directory: project, git, environment });
      const initialized = yield* fs.exists(inits);
      expect([made, initialized]).toEqual([false, false]);
    })));

  test("does nothing, and does not fail, without git", () =>
    run(Effect.gen(function* () {
      const { fs, path, project, environment } = yield* folder;
      const made = yield* initGitRepository({ directory: project, git: path.join(project, "no-git-here"), environment });
      const repository = yield* fs.exists(path.join(project, ".git"));
      expect([made, repository]).toEqual([false, false]);
    })));
});
