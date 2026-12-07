/**
 * install.sh, as the site serves it and `curl -fsSL <site>/install | bash` runs it: in an empty home, with Bun on PATH (this one, its global
 * folder in that home) and a release served from here, it installs `mk` once it matches the release's SHA256SUMS, sets
 * up tab completion and says what to run next; it upgrades a Bun too old for mk, refuses what it cannot trust, and a
 * script cut short runs nothing. shellcheck finds nothing in it. install.ps1 the same in Windows PowerShell, as
 * `irm <site>/install.ps1 | iex` runs it.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Path, Schema, Stream, String, type Scope } from "effect";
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

const temporary = Effect.fn("temporary")(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "mk-install-" }).pipe(Effect.flatMap(fs.realPath));
});

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/**
 * A stand-in release: a CLI package whose `mk` answers --version and remembers `completions install`, with the
 * SHA256SUMS of a release, or with `tampered`, sums of some other file.
 */
const release = Effect.fn("release")(function* (work: string, options: { readonly tampered?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cli = path.join(work, "cli");
  yield* fs.makeDirectory(cli);
  yield* fs.writeFileString(path.join(cli, "package.json"), '{ "name": "@minekube/cli", "version": "1.2.3", "bin": { "mk": "cli.js", "minekube": "cli.js" } }\n');
  yield* fs.writeFileString(path.join(cli, "cli.js"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("1.2.3 (build test)");
if (args[0] === "completions") {
  await Bun.write(\`\${process.env.HOME}/completions-installed\`, args.join(" "));
  console.log("Installed tab completion (stand-in).");
}
`, { mode: 0o755 });
  const tarball = path.join(work, "minekube-cli.tgz");
  const packed = yield* ran(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--filename", tarball], { cwd: cli, stdin: "ignore" }));
  expect(packed.code).toBe(0);
  const bytes = yield* fs.readFile(tarball);
  const summed = options.tampered === true ? new TextEncoder().encode("another file") : bytes;
  const sums = `${sha256(new TextEncoder().encode("{}"))}  manifest.json\n${sha256(summed)}  minekube-cli.tgz\n`;
  const requested: Array<string> = [];
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      const file = /^\/releases\/(?:latest\/download|download\/v7)\/(minekube-cli\.tgz|SHA256SUMS)$/.exec(pathname)?.[1];
      if (file === "minekube-cli.tgz") return new Response(Uint8Array.from(bytes));
      if (file === "SHA256SUMS") return new Response(sums);
      return new Response(null, { status: 404 });
    } })),
    (server) => Effect.promise(() => server.stop(true)),
  );
  return { releases: `http://127.0.0.1:${server.port}/releases`, requested };
});

/**
 * An empty home, and a folder with `bun` in it that installs globally into that home, as Bun's installer sets it up.
 * An `old` one says it is 1.1.0 until `bun upgrade` upgrades it; a `stuck` one cannot upgrade, as a package manager's.
 */
const machine = Effect.fn("machine")(function* (work: string, bun: "current" | "old" | "stuck" = "current") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(work, "home");
  const tools = path.join(work, "tools");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(tools);
  const upgrade = bun === "old" ? 'touch "$HOME/bun-upgraded"; exit 0' : "echo 'error: installed with a package manager' >&2; exit 1";
  const old = bun === "current" ? "" : `if [ "$1" = --version ] && [ ! -f "$HOME/bun-upgraded" ]; then echo 1.1.0; exit 0; fi
if [ "$1" = upgrade ]; then ${upgrade}; fi
`;
  yield* fs.writeFileString(path.join(tools, "bun"), `#!/bin/sh\n${old}BUN_INSTALL="$HOME/.bun" exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  return { home, tools, bin: path.join(home, ".bun", "bin") };
});

/** `source` run as `curl … | bash` runs it, with `env` such as MINEKUBE_VERSION. */
const piped = (given: { readonly source: string; readonly home: string; readonly path: string; readonly env?: Record<string, string> }) =>
  ran(ChildProcess.make("bash", [], {
    env: { HOME: given.home, PATH: given.path, ...given.env },
    extendEnv: false,
    stdin: Stream.make(new TextEncoder().encode(given.source)),
  }));

/** The script as the site serves it for `releases`, run as `curl … | bash` runs it. */
const install = Effect.fn("install")(function* (given: { readonly home: string; readonly path: string; readonly releases: string; readonly env?: Record<string, string> }) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(script);
  return yield* piped({ ...given, source: renderInstaller({ source, releases: given.releases }) });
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
      const work = yield* temporary();
      const { releases, requested } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const first = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(first.output).toBe(`Installing mk from ${releases}/latest/download/minekube-cli.tgz\nInstalled tab completion (stand-in).\nDone. Run: mk login\n`);
      expect(first.code).toBe(0);
      const version = yield* ran(ChildProcess.make(`${bin}/mk`, ["--version"], { env: { HOME: home, PATH: `${bin}:${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      const completions = yield* fs.readFileString(`${home}/completions-installed`);
      expect(completions).toBe("completions install");
      // A run again downloads the release again: latest is whatever it is now.
      const again = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(again.code).toBe(0);
      expect(Array.filter(requested, (pathname) => pathname === "/releases/latest/download/minekube-cli.tgz").length).toBe(2);
      expect(Array.filter(requested, (pathname) => pathname === "/releases/latest/download/SHA256SUMS").length).toBe(2);
    })), 60_000);

  test("MINEKUBE_VERSION pins a release, and without Bun's bin folder on PATH it names the line to add", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const installed = yield* install({ home, path: `${tools}:/usr/bin:/bin`, releases, env: { MINEKUBE_VERSION: "v7" } });
      expect(installed.code).toBe(0);
      expect(installed.output).toContain(`Installing mk from ${releases}/download/v7/minekube-cli.tgz\n`);
      expect(installed.output).toContain(`export PATH="${bin}:$PATH"`);
      const there = yield* fs.exists(`${bin}/mk`);
      expect(there).toBe(true);
    })), 60_000);

  test("installs nothing that does not match the release's SHA256SUMS", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases } = yield* release(work, { tampered: true });
      const { home, tools, bin } = yield* machine(work);
      const failed = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(failed.output).toEndWith(`error: ${releases}/latest/download/minekube-cli.tgz does not match ${releases}/latest/download/SHA256SUMS, so it is not installed\n`);
      expect(failed.code).toBe(1);
      const there = yield* fs.exists(`${bin}/mk`);
      expect(there).toBe(false);
    })), 60_000);

  test("downloads over https, http only from this machine, and only a release a tag names", () =>
    run(Effect.gen(function* () {
      const work = yield* temporary();
      const { releases, requested } = yield* release(work);
      const { home, tools } = yield* machine(work);
      const refused = [
        [{ MINEKUBE_RELEASES: "http://example.com/releases" }, "error: MINEKUBE_RELEASES must be an https:// URL, not http://example.com/releases\n"],
        [{ MINEKUBE_RELEASES: "http://localhost.example.com/releases" }, "error: MINEKUBE_RELEASES must be an https:// URL, not http://localhost.example.com/releases\n"],
        [{ MINEKUBE_VERSION: "v1/../../x" }, "error: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not v1/../../x\n"],
        [{ MINEKUBE_VERSION: "v1;id" }, "error: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not v1;id\n"],
      ] as const;
      for (const [env, error] of refused) {
        const failed = yield* install({ home, path: `${tools}:/usr/bin:/bin`, releases, env });
        expect(failed.output).toBe(error);
        expect(failed.code).toBe(1);
      }
      expect(requested).toEqual([]);
    })), 60_000);

  test("upgrades a Bun too old for mk first, and says what to do when it cannot", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const served = yield* temporary();
      const { releases } = yield* release(served);
      const oldWork = yield* temporary();
      const old = yield* machine(oldWork, "old");
      const upgraded = yield* install({ home: old.home, path: `${old.bin}:${old.tools}:/usr/bin:/bin`, releases });
      expect(upgraded.output).toStartWith(`Bun 1.1.0 is older than 1.4.4, which mk needs: upgrading it with bun upgrade\nInstalling mk from ${releases}/latest/download/minekube-cli.tgz\n`);
      expect(upgraded.code).toBe(0);
      const stuckWork = yield* temporary();
      const stuck = yield* machine(stuckWork, "stuck");
      const failed = yield* install({ home: stuck.home, path: `${stuck.tools}:/usr/bin:/bin`, releases });
      expect(failed.output).toBe(`Bun 1.1.0 is older than 1.4.4, which mk needs: upgrading it with bun upgrade
error: installed with a package manager
error: mk needs Bun 1.4.4 or newer, and ${path.join(stuck.tools, "bun")} is 1.1.0: upgrade it, then run this again
`);
      expect(failed.code).toBe(1);
      const there = yield* fs.exists(path.join(stuck.home, ".minekube"));
      expect(there).toBe(false);
    })), 60_000);

  test("cut short anywhere, as a broken download leaves it, it runs nothing", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases, requested } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const source = yield* fs.readFileString(script);
      const lines = String.split("\n")(renderInstaller({ source, releases }));
      // Every cut before the last line, `main "$@"`.
      expect(lines.at(-2)).toBe('main "$@"');
      for (let end = 1; end < lines.length - 2; end++) {
        const { output } = yield* piped({ source: Array.join(lines.slice(0, end), "\n"), home, path: `${bin}:${tools}:/usr/bin:/bin` });
        expect(output, `cut after line ${end}`).not.toContain("Installing");
      }
      expect(requested).toEqual([]);
      const there = yield* fs.exists(`${home}/.minekube`);
      expect(there).toBe(false);
    })), 120_000);

  test("fails before installing anything when no release names where to install from", () =>
    run(Effect.gen(function* () {
      const work = yield* temporary();
      const { home, tools } = yield* machine(work);
      // The script as the repository holds it: only the site fills in its releases.
      const failed = yield* ran(ChildProcess.make("bash", [script], { env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(failed.code).toBe(1);
      expect(failed.output).toBe("error: no releases to install from: set MINEKUBE_RELEASES\n");
    })));
});

test("both installers want the Bun the released package says mk needs", () =>
  run(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { engines } = yield* fs.readFileString(path.join(import.meta.dir, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ engines: Schema.Struct({ bun: Schema.String }) })))),
    );
    expect(engines.bun).toStartWith(">=");
    const floor = String.slice(2)(engines.bun);
    const sh = yield* fs.readFileString(script);
    const ps1 = yield* fs.readFileString(path.join(import.meta.dir, "install.ps1"));
    expect(sh).toContain(`\nbun_floor=${floor}\n`);
    expect(ps1).toContain(`$bunFloor = '${floor}'`);
  })));

/** Runs `script` in Windows PowerShell. */
const powershell = (script: string, env: Record<string, string> = {}) =>
  ran(ChildProcess.make("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { env, extendEnv: true, stdin: "ignore" }));

// install.ps1 puts Bun's global bin folder on the user's PATH in the registry, so it runs only where that is thrown
// away with the machine: on Windows in CI.
// oxlint-disable-next-line effecttsgo/process-env -- which tests run is decided before any Effect runs.
describe.if(process.platform === "win32" && process.env.CI === "true")("install.ps1", () => {
  test("installs mk with the Bun on PATH, sets up tab completion and adds Bun's bin folder to the user's PATH once, leaving the rest as it is", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* temporary();
      const { releases } = yield* release(work);
      const home = path.join(work, "home");
      yield* fs.makeDirectory(home);
      const global = path.join(work, "bun");
      const source = yield* fs.readFileString(path.join(import.meta.dir, "install.ps1"));
      const served = path.join(work, "install.ps1");
      yield* fs.writeFileString(served, renderInstaller({ source, releases }));
      // The user's PATH as it is, back when the test ends, and with an entry Windows expands when it reads it.
      const saved = path.join(work, "environment.reg");
      const exported = yield* ran(ChildProcess.make("reg", ["export", "HKCU\\Environment", saved, "/y"], { stdin: "ignore" }));
      expect(exported.code).toBe(0);
      yield* Effect.addFinalizer(() => Effect.ignore(ran(ChildProcess.make("reg", ["import", saved], { stdin: "ignore" }))));
      const key = "$k = (Get-Item -Path 'HKCU:').OpenSubKey('Environment', $true)";
      const seeded = yield* powershell(`${key}; $v = $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); $k.SetValue('Path', (@($v -split ';' | Where-Object { $_ }) + '%USERPROFILE%\\minekube-install-test') -join ';', 'ExpandString')`);
      expect(seeded.code).toBe(0);

      const env = { HOME: home, BUN_INSTALL: global };
      const installed = yield* powershell(`Get-Content -Raw '${served}' | iex`, env);
      expect(installed.output).toContain(`Installing mk from ${releases}/latest/download/minekube-cli.tgz`);
      expect(installed.output).toContain("Installed tab completion (stand-in).");
      expect(installed.output).toContain("Done.");
      expect(installed.code).toBe(0);
      const again = yield* powershell(`Get-Content -Raw '${served}' | iex`, env);
      expect(again.code).toBe(0);
      const version = yield* ran(ChildProcess.make(path.join(global, "bin", "mk.exe"), ["--version"], { env, extendEnv: true, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      const completions = yield* fs.readFileString(path.join(home, "completions-installed"));
      expect(completions).toBe("completions install --shell powershell");

      const read = yield* powershell(`${key}; $k.GetValueKind('Path').ToString(); $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')`);
      const [kind, value] = String.split(/\r?\n/)(String.trim(read.output));
      expect(kind).toBe("ExpandString");
      const entries = String.split(";")(value ?? "");
      expect(entries).toContain("%USERPROFILE%\\minekube-install-test");
      expect(Array.filter(entries, (entry) => String.toLowerCase(entry) === String.toLowerCase(path.join(global, "bin"))).length).toBe(1);
    })), 180_000);
});
