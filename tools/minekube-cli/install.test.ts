/**
 * install.sh, as the site serves it and `curl -fsSL <site>/install | bash` runs it: in an empty home, with Bun on PATH (this one, its global
 * folder in that home) and a release served from here, it installs `mk`, sets up tab completion and says what to run
 * next. shellcheck finds nothing in it. install.ps1 the same in Windows PowerShell, as `irm <site>/install.ps1 | iex` runs it.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Path, Stream, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BunServices } from "@effect/platform-bun";
import { renderInstaller } from "../../apps/website/src/installers.ts";

const script = `${import.meta.dir}/install.sh`;

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(BunServices.layer)));

/** Runs `command` to its end: its exit code and what it printed, both streams in one. */
const ran = Effect.fn("ran")(function* (command: ChildProcess.Command) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(command);
  const output = yield* handle.all.pipe(Stream.decodeText(), Stream.mkString);
  const code = yield* handle.exitCode;
  return { code: Number(code), output };
});

/** A stand-in release: a CLI package whose `mk` answers --version and remembers `completions install`. */
const release = Effect.fn("release")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cli = path.join(work, "cli");
  yield* fs.makeDirectory(cli);
  yield* fs.writeFileString(path.join(cli, "package.json"), '{ "name": "@minekube/cli", "version": "1.2.3", "bin": { "mk": "cli.js", "minekube": "cli.js" } }\n');
  yield* fs.writeFileString(path.join(cli, "cli.js"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("1.2.3 (build test)");
if (args[0] === "completions") await Bun.write(\`\${process.env.HOME}/completions-installed\`, args.join(" "));
`, { mode: 0o755 });
  const tarball = path.join(work, "minekube-cli.tgz");
  const packed = yield* ran(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--filename", tarball], { cwd: cli, stdin: "ignore" }));
  expect(packed.code).toBe(0);
  const bytes = yield* fs.readFile(tarball);
  const requested: Array<string> = [];
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      return pathname === "/releases/latest/download/minekube-cli.tgz" || pathname === "/releases/download/v7/minekube-cli.tgz"
        ? new Response(Uint8Array.from(bytes))
        : new Response(null, { status: 404 });
    } })),
    (server) => Effect.promise(() => server.stop(true)),
  );
  return { releases: `http://127.0.0.1:${server.port}/releases`, requested };
});

/** An empty home, and a folder with `bun` in it that installs globally into that home, as Bun's installer sets it up. */
const machine = Effect.fn("machine")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(work, "home");
  const tools = path.join(work, "tools");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(tools);
  yield* fs.writeFileString(path.join(tools, "bun"), `#!/bin/sh\nBUN_INSTALL="$HOME/.bun" exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  return { home, tools, bin: path.join(home, ".bun", "bin") };
});

/** The script as the site serves it for `releases`, run as `curl … | bash` runs it, with `version` as MINEKUBE_VERSION. */
const install = Effect.fn("install")(function* (given: { readonly home: string; readonly path: string; readonly releases: string; readonly version?: string }) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(script);
  const served = renderInstaller({ source, releases: given.releases, version: "latest" });
  return yield* ran(ChildProcess.make("bash", [], {
    env: { HOME: given.home, PATH: given.path, ...(given.version === undefined ? {} : { MINEKUBE_VERSION: given.version }) },
    extendEnv: false,
    stdin: Stream.make(new TextEncoder().encode(served)),
  }));
});

describe.skipIf(process.platform === "win32")("install.sh", () => {
  test("shellcheck finds nothing in it", () =>
    run(Effect.gen(function* () {
      const checked = yield* ran(ChildProcess.make("shellcheck", [script], { stdin: "ignore" }));
      expect(checked.output).toBe("");
      expect(checked.code).toBe(0);
    })));

  test("installs mk with the Bun on PATH, sets up tab completion and says to log in, again to upgrade", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-install-" }).pipe(Effect.flatMap(fs.realPath));
      const { releases, requested } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const first = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(first.code).toBe(0);
      expect(first.output).toBe(`Installing mk from ${releases}/latest/download/minekube-cli.tgz\nDone. Run: mk login\n`);
      const version = yield* ran(ChildProcess.make(`${bin}/mk`, ["--version"], { env: { HOME: home, PATH: `${bin}:${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      const completions = yield* fs.readFileString(`${home}/completions-installed`);
      expect(completions).toBe("completions install");
      // A run again downloads the release again: latest is whatever it is now.
      const again = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(again.code).toBe(0);
      expect(Array.filter(requested, (pathname) => pathname === "/releases/latest/download/minekube-cli.tgz").length).toBe(2);
    })), 60_000);

  test("MINEKUBE_VERSION pins a release, and without Bun's bin folder on PATH it names the line to add", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-install-" }).pipe(Effect.flatMap(fs.realPath));
      const { releases } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const installed = yield* install({ home, path: `${tools}:/usr/bin:/bin`, releases, version: "v7" });
      expect(installed.code).toBe(0);
      expect(installed.output).toContain(`Installing mk from ${releases}/download/v7/minekube-cli.tgz\n`);
      expect(installed.output).toContain(`export PATH="${bin}:$PATH"`);
      const there = yield* fs.exists(`${bin}/mk`);
      expect(there).toBe(true);
    })), 60_000);

  test("fails before installing anything when no release names where to install from", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-install-" }).pipe(Effect.flatMap(fs.realPath));
      const { home, tools } = yield* machine(work);
      // The script as the repository holds it: only the site fills in its releases.
      const failed = yield* ran(ChildProcess.make("bash", [script], { env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(failed.code).toBe(1);
      expect(failed.output).toBe("error: no releases to install from: set MINEKUBE_RELEASES\n");
    })));
});

// install.ps1 puts Bun's global bin folder on the user's PATH in the registry, so it runs only where that is thrown
// away with the machine: on Windows in CI.
// oxlint-disable-next-line effecttsgo/process-env -- which tests run is decided before any Effect runs.
describe.if(process.platform === "win32" && process.env.CI === "true")("install.ps1", () => {
  test("installs mk with the Bun on PATH, sets up tab completion and says what to run next", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-install-" }).pipe(Effect.flatMap(fs.realPath));
      const { releases } = yield* release(work);
      const home = path.join(work, "home");
      yield* fs.makeDirectory(home);
      const global = path.join(work, "bun");
      const source = yield* fs.readFileString(path.join(import.meta.dir, "install.ps1"));
      const served = path.join(work, "install.ps1");
      yield* fs.writeFileString(served, renderInstaller({ source, releases, version: "latest" }));
      const env = { HOME: home, BUN_INSTALL: global };
      const installed = yield* ran(ChildProcess.make("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Get-Content -Raw '${served}' | iex`], { env, extendEnv: true, stdin: "ignore" }));
      expect(installed.code).toBe(0);
      expect(installed.output).toContain(`Installing mk from ${releases}/latest/download/minekube-cli.tgz`);
      expect(installed.output).toContain("Done.");
      const version = yield* ran(ChildProcess.make(path.join(global, "bin", "mk.exe"), ["--version"], { env, extendEnv: true, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      const completions = yield* fs.readFileString(path.join(home, "completions-installed"));
      expect(completions).toBe("completions install --shell powershell");
    })), 120_000);
});
