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
import { renderInstaller } from "../platform/website/src/installers.ts";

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
 * Stand-in releases, as GitHub serves them: `latest` redirects to the newest release's tag, and each release, tagged
 * with its build, has a CLI package whose `mk` says its build in --version and remembers `completions install`, its
 * manifest and SHA256SUMS, or with `tampered`, sums of some other file. `test` is the latest, `v7` an older one;
 * `publish` makes another build the latest.
 */
const release = Effect.fn("release")(function* (work: string, options: { readonly tampered?: boolean; readonly bun?: string } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const builds = new Map<string, { readonly tarball: Uint8Array; readonly manifest: string; readonly sums: string }>();
  const pack = Effect.fn("pack")(function* (build: string) {
    const cli = path.join(work, `cli-${build}`);
    yield* fs.makeDirectory(cli);
    yield* fs.writeFileString(path.join(cli, "package.json"), '{ "name": "@minekube/cli", "version": "1.2.3", "bin": { "mk": "cli.js", "minekube": "cli.js" } }\n');
    yield* fs.writeFileString(path.join(cli, "cli.js"), `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("1.2.3 (build ${build})");
if (args[0] === "completions") {
  await Bun.write(\`\${process.env.HOME}/completions-installed\`, args.join(" "));
  console.log("Installed tab completion (stand-in).");
}
`, { mode: 0o755 });
    const file = path.join(work, `minekube-cli-${build}.tgz`);
    const packed = yield* ran(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--filename", file], { cwd: cli, stdin: "ignore" }));
    expect(packed.code).toBe(0);
    const tarball = yield* fs.readFile(file);
    const manifest = `{ "build": "${build}", "bun": "${options.bun ?? "1.4.4"}" }\n`;
    const summed = options.tampered === true ? new TextEncoder().encode("another file") : tarball;
    builds.set(build, { tarball, manifest, sums: `${sha256(new TextEncoder().encode(manifest))}  manifest.json\n${sha256(summed)}  minekube-cli.tgz\n` });
  });
  yield* pack("test");
  yield* pack("v7");
  const latest = { build: "test" };
  const requested: Array<string> = [];
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      if (pathname === "/releases/latest") return new Response(null, { status: 302, headers: { location: `/releases/tag/${latest.build}` } });
      const [, tag = "", file] = /^\/releases\/download\/([^/]+)\/(minekube-cli\.tgz|SHA256SUMS|manifest\.json)$/.exec(pathname) ?? [];
      const served = builds.get(tag);
      if (served === undefined) return new Response(null, { status: 404 });
      if (file === "minekube-cli.tgz") return new Response(Uint8Array.from(served.tarball));
      if (file === "manifest.json") return new Response(served.manifest);
      return new Response(served.sums);
    } })),
    (server) => Effect.promise(() => server.stop(true)),
  );
  const publish = (build: string) => Effect.andThen(pack(build), Effect.sync(() => { latest.build = build; }));
  return { releases: `http://127.0.0.1:${server.port}/releases`, requested, publish };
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

/**
 * A machine without Bun: `curl` there hands out a stand-in for Bun's installer at https://bun.sh/install, which puts
 * the stand-in `bun` into ~/.bun/bin and, as Bun's does, adds that to ~/.zshrc when it can write it, else names the
 * lines to add. Everything else `curl` gets goes to the real one.
 */
const withoutBun = Effect.fn("withoutBun")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(work, "home");
  const tools = path.join(work, "tools");
  yield* fs.makeDirectory(home, { recursive: true });
  yield* fs.makeDirectory(tools, { recursive: true });
  const bunInstaller = path.join(work, "bun-install.sh");
  yield* fs.writeFileString(bunInstaller, `bin="$HOME/.bun/bin"
mkdir -p "$bin"
printf '#!/bin/sh\\nBUN_INSTALL="$HOME/.bun" exec "%s" "$@"\\n' "${process.execPath}" >"$bin/bun"
chmod +x "$bin/bun"
echo "bun was installed successfully to ~/.bun/bin/bun"
if [ -w "$HOME/.zshrc" ]; then
  printf '\\n# bun\\nexport BUN_INSTALL="$HOME/.bun"\\nexport PATH="$BUN_INSTALL/bin:$PATH"\\n' >>"$HOME/.zshrc"
  echo 'Added "~/.bun/bin" to $PATH in "~/.zshrc"'
else
  echo 'Manually add the directory to ~/.zshrc (or similar):'
  echo '  export PATH="$BUN_INSTALL/bin:$PATH"'
fi
`);
  const realCurl = (yield* fs.exists("/usr/bin/curl")) ? "/usr/bin/curl" : "/bin/curl";
  yield* fs.writeFileString(path.join(tools, "curl"), `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = https://bun.sh/install ]; then cat "${bunInstaller}"; exit 0; fi
done
exec ${realCurl} "$@"
`, { mode: 0o755 });
  return { home, tools, bin: path.join(home, ".bun", "bin") };
});

/** `source` run as `curl … | bash -s -- <args>` runs it, with `env` such as MINEKUBE_VERSION. */
const piped = (given: { readonly source: string; readonly home: string; readonly path: string; readonly env?: Record<string, string>; readonly args?: ReadonlyArray<string> }) =>
  ran(ChildProcess.make("/bin/bash", given.args === undefined ? [] : ["-s", "--", ...given.args], {
    env: { HOME: given.home, PATH: given.path, ...given.env },
    extendEnv: false,
    stdin: Stream.make(new TextEncoder().encode(given.source)),
  }));

/** The script as the site serves it for `releases`, run as `curl … | bash` runs it. */
const installed = Effect.fn("install")(function* (given: { readonly home: string; readonly path: string; readonly releases: string; readonly env?: Record<string, string>; readonly args?: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(script);
  return yield* piped({ ...given, source: renderInstaller({ source, releases: given.releases }) });
});
const install = installed;

describe.skipIf(process.platform === "win32")("install.sh", () => {
  test("shellcheck finds nothing in it", () =>
    run(Effect.gen(function* () {
      const checked = yield* ran(ChildProcess.make("shellcheck", [script], { stdin: "ignore" }));
      expect(checked.output).toBe("");
      expect(checked.code).toBe(0);
    })));

  test("installs mk with the Bun on PATH, sets up tab completion and says to log in, and run again updates it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases, requested, publish } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const first = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(first.output).toBe(`Installing mk from ${releases}/download/test/minekube-cli.tgz\nInstalled tab completion (stand-in).\nDone. Run: mk login\n`);
      expect(first.code).toBe(0);
      const version = yield* ran(ChildProcess.make(`${bin}/mk`, ["--version"], { env: { HOME: home, PATH: `${bin}:${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      const completions = yield* fs.readFileString(`${home}/completions-installed`);
      expect(completions).toBe("completions install");
      // Run again, it asks which release is the latest, and downloads nothing for the build it has.
      const again = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(again.output).toBe("mk test is already the latest.\n");
      expect(again.code).toBe(0);
      // Recorded the latest as mk's update notice keeps its last check, so it names no release older than this one.
      const recorded = yield* fs.readFileString(`${home}/.minekube/update-check.json`);
      expect(recorded).toMatch(/^\{"latest":"test","checkedAt":\d{13}\}\n$/);
      expect(Array.filter(requested, String.endsWith("/minekube-cli.tgz"))).toEqual(["/releases/download/test/minekube-cli.tgz"]);
      // A newer release: run again, it updates.
      yield* publish("next");
      const updated = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(updated.output).toBe(`Installing mk from ${releases}/download/next/minekube-cli.tgz\nUpdated mk from test to next.\n`);
      expect(updated.code).toBe(0);
      const latest = yield* fs.readFileString(`${home}/.minekube/update-check.json`);
      expect(latest).toStartWith('{"latest":"next",');
      const now = yield* ran(ChildProcess.make(`${bin}/mk`, ["--version"], { env: { HOME: home, PATH: `${bin}:${tools}:/usr/bin:/bin` }, extendEnv: false, stdin: "ignore" }));
      expect(now.output).toBe("1.2.3 (build next)\n");
      const pinned = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases, args: ["next"] });
      expect(pinned.output).toBe("mk next is already installed.\n");
    })), 60_000);

  test("MINEKUBE_VERSION pins a release, and without Bun's bin folder on PATH it names the line to add", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const installed = yield* install({ home, path: `${tools}:/usr/bin:/bin`, releases, env: { MINEKUBE_VERSION: "v7", SHELL: "/bin/sh" } });
      expect(installed.code).toBe(0);
      expect(installed.output).toContain(`Installing mk from ${releases}/download/v7/minekube-cli.tgz\n`);
      expect(installed.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.profile, open a new terminal, then run: mk login\n  export PATH="$HOME/.bun/bin:$PATH"\n');
      const there = yield* fs.exists(`${bin}/mk`);
      expect(there).toBe(true);
    })), 60_000);

  test("--help says what it takes, a tag as the argument pins a release, and anything else is refused", () =>
    run(Effect.gen(function* () {
      const work = yield* temporary();
      const { releases, requested } = yield* release(work);
      const { home, tools, bin } = yield* machine(work);
      const path = `${bin}:${tools}:/usr/bin:/bin`;
      const help = yield* install({ home, path, releases, args: ["--help"] });
      expect(help.code).toBe(0);
      expect(help.output).toContain("curl -fsSL <site>/install | bash -s -- v1.2.3      the release with this tag\n");
      const refused = [
        [["--bogus"], "error: --bogus is no option of this installer; --help says what it takes\n"],
        [["v7", "v8"], "error: it takes one argument, a release's tag, such as v1.2.3; --help says what it takes\n"],
        [["v1/../x"], "error: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not v1/../x\n"],
        [[".."], "error: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not ..\n"],
        [["_v1"], "error: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not _v1\n"],
      ] as const;
      for (const [args, error] of refused) {
        const failed = yield* install({ home, path, releases, args });
        expect(failed.output).toBe(error);
        expect(failed.code).toBe(1);
      }
      expect(requested).toEqual([]);
      const pinned = yield* install({ home, path, releases, args: ["v7"], env: { MINEKUBE_VERSION: "latest" } });
      expect(pinned.code).toBe(0);
      expect(pinned.output).toStartWith(`Installing mk from ${releases}/download/v7/minekube-cli.tgz\n`);
    })), 60_000);

  test("without Bun's bin folder on PATH, it names the line for the person's shell, or says a new terminal has it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases } = yield* release(work);
      const { home, tools } = yield* machine(work);
      const path = `${tools}:/usr/bin:/bin`;
      // Each run a first install, not an update of the one before.
      const install = (given: Parameters<typeof installed>[0]) => Effect.andThen(fs.remove(`${home}/.bun`, { recursive: true, force: true }), installed(given));
      const zsh = yield* install({ home, path, releases, env: { SHELL: "/bin/zsh" } });
      expect(zsh.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.zshrc, open a new terminal, then run: mk login\n  export PATH="$HOME/.bun/bin:$PATH"\n');
      const fish = yield* install({ home, path, releases, env: { SHELL: "/usr/local/bin/fish" } });
      expect(fish.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.config/fish/config.fish, open a new terminal, then run: mk login\n  set --export PATH "$HOME/.bun/bin" $PATH\n');
      // As Bun's installer writes it, and as a person may: either way a new terminal has it. Commented out, it does not.
      for (const profile of ['export BUN_INSTALL="$HOME/.bun"\nexport PATH="$BUN_INSTALL/bin:$PATH"\n', 'export PATH="$HOME/.bun/bin:$PATH"\n']) {
        yield* fs.writeFileString(`${home}/.zshrc`, profile);
        const added = yield* install({ home, path, releases, env: { SHELL: "/bin/zsh" } });
        expect(added.output).toEndWith("Done. Open a new terminal, then run: mk login\n");
      }
      yield* fs.writeFileString(`${home}/.zshrc`, '# export PATH="$HOME/.bun/bin:$PATH"\n  #export BUN_INSTALL="$HOME/.bun" PATH="$BUN_INSTALL/bin:$PATH"\n');
      const commented = yield* install({ home, path, releases, env: { SHELL: "/bin/zsh" } });
      expect(commented.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.zshrc, open a new terminal, then run: mk login\n  export PATH="$HOME/.bun/bin:$PATH"\n');

      // Bash: ~/.bashrc on Linux; on macOS, whose terminals start a login shell, ~/.bash_profile, and either has it
      // where Bun's installer adds it, to the first of them there.
      const on = Effect.fn("on")(function* (system: string) {
        const uname = `${work}/${system}`;
        yield* fs.makeDirectory(uname);
        yield* fs.writeFileString(`${uname}/uname`, `#!/bin/sh\necho ${system}\n`, { mode: 0o755 });
        return `${uname}:${path}`;
      });
      const linux = yield* on("Linux");
      const darwin = yield* on("Darwin");
      const bash = { SHELL: "/bin/bash" };
      const onLinux = yield* install({ home, path: linux, releases, env: bash });
      expect(onLinux.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.bashrc, open a new terminal, then run: mk login\n  export PATH="$HOME/.bun/bin:$PATH"\n');
      const onMac = yield* install({ home, path: darwin, releases, env: bash });
      expect(onMac.output).toEndWith('Done. Add ~/.bun/bin to your PATH with this line in ~/.bash_profile, open a new terminal, then run: mk login\n  export PATH="$HOME/.bun/bin:$PATH"\n');
      for (const profile of [".bash_profile", ".bashrc"]) {
        yield* fs.writeFileString(`${home}/${profile}`, 'export BUN_INSTALL="$HOME/.bun"\nexport PATH="$BUN_INSTALL/bin:$PATH"\n');
        const added = yield* install({ home, path: darwin, releases, env: bash });
        expect(added.output).toEndWith("Done. Open a new terminal, then run: mk login\n");
        yield* fs.remove(`${home}/${profile}`);
      }
    })), 60_000);

  test("installs Bun with Bun's installer when it is missing, saying what that says, and needs unzip for it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* temporary();
      const { releases } = yield* release(work);
      const fresh = yield* withoutBun(path.join(work, "fresh"));
      const installed = yield* install({ home: fresh.home, path: `${fresh.tools}:/usr/bin:/bin`, releases, env: { SHELL: "/bin/zsh" } });
      expect(installed.code).toBe(0);
      expect(installed.output).toStartWith(`Installing Bun, which runs mk (https://bun.com), with its installer:
  bun was installed successfully to ~/.bun/bin/bun
  Manually add the directory to ~/.zshrc (or similar):
    export PATH="$BUN_INSTALL/bin:$PATH"
Installing mk from ${releases}/download/test/minekube-cli.tgz
`);
      expect(installed.output).toEndWith("Done. Add Bun's bin folder to your PATH as Bun's installer says above, open a new terminal, then run: mk login\n");
      const there = yield* fs.exists(`${fresh.bin}/mk`);
      expect(there).toBe(true);
      // mk runs on the Bun just installed, which is on no PATH yet.
      const completions = yield* fs.readFileString(`${fresh.home}/completions-installed`);
      expect(completions).toBe("completions install");
      expect(installed.output).not.toContain("Tab completion is not set up");

      const withProfile = yield* withoutBun(path.join(work, "with-profile"));
      yield* fs.writeFileString(`${withProfile.home}/.zshrc`, "");
      const added = yield* install({ home: withProfile.home, path: `${withProfile.tools}:/usr/bin:/bin`, releases, env: { SHELL: "/bin/zsh" } });
      expect(added.output).toContain('  Added "~/.bun/bin" to $PATH in "~/.zshrc"\n');
      expect(added.output).toEndWith("Done. Open a new terminal, then run: mk login\n");

      // Only what the installer needs before unzip: no unzip there.
      const bare = yield* withoutBun(path.join(work, "bare"));
      for (const tool of ["uname", "shasum", "sha256sum"]) {
        for (const directory of ["/usr/bin", "/bin"]) {
          const there = yield* fs.exists(path.join(directory, tool));
          const linked = yield* fs.exists(path.join(bare.tools, tool));
          if (there && !linked) yield* fs.symlink(path.join(directory, tool), path.join(bare.tools, tool));
        }
      }
      const failed = yield* install({ home: bare.home, path: bare.tools, releases });
      expect(failed.output).toBe("error: unzip is needed to install Bun, which runs mk: install it, then run this again\n");
      expect(failed.code).toBe(1);
    })), 60_000);

  test("installs nothing that does not match the release's SHA256SUMS", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const work = yield* temporary();
      const { releases } = yield* release(work, { tampered: true });
      const { home, tools, bin } = yield* machine(work);
      const failed = yield* install({ home, path: `${bin}:${tools}:/usr/bin:/bin`, releases });
      expect(failed.output).toEndWith(`error: ${releases}/download/test/minekube-cli.tgz does not match ${releases}/download/test/SHA256SUMS, so it is not installed\n`);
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
      expect(upgraded.output).toStartWith(`Bun 1.1.0 is older than 1.4.4, which mk needs: upgrading it with bun upgrade\nInstalling mk from ${releases}/download/test/minekube-cli.tgz\n`);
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
  test("installs mk with the Bun on PATH, sets up tab completion and adds Bun's bin folder to the user's PATH once, leaving the rest as it is; run again, it updates", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* temporary();
      const { releases, publish } = yield* release(work);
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
      expect(installed.output).toContain(`Installing mk from ${releases}/download/test/minekube-cli.tgz`);
      expect(installed.output).toContain("Installed tab completion (stand-in).");
      expect(installed.output).toContain("Done.");
      expect(installed.code).toBe(0);
      const again = yield* powershell(`Get-Content -Raw '${served}' | iex`, env);
      expect(again.output).toContain("mk test is already the latest.");
      expect(again.code).toBe(0);
      const version = yield* ran(ChildProcess.make(path.join(global, "bin", "mk.exe"), ["--version"], { env, extendEnv: true, stdin: "ignore" }));
      expect(version.output).toBe("1.2.3 (build test)\n");
      yield* publish("next");
      const updated = yield* powershell(`Get-Content -Raw '${served}' | iex; "left: $([bool]$env:MINEKUBE_NO_UPDATE_CHECK)"`, env);
      expect(updated.output).toContain(`Installing mk from ${releases}/download/next/minekube-cli.tgz`);
      expect(updated.output).toContain("Updated mk from test to next.");
      expect(updated.output).toContain("left: False");
      expect(updated.code).toBe(0);
      const completions = yield* fs.readFileString(path.join(home, "completions-installed"));
      expect(completions).toBe("completions install --shell powershell");

      const read = yield* powershell(`${key}; $k.GetValueKind('Path').ToString(); $k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')`);
      const [kind, value] = String.split(/\r?\n/)(String.trim(read.output));
      expect(kind).toBe("ExpandString");
      const entries = String.split(";")(value ?? "");
      expect(entries).toContain("%USERPROFILE%\\minekube-install-test");
      expect(Array.filter(entries, (entry) => String.toLowerCase(entry) === String.toLowerCase(path.join(global, "bin"))).length).toBe(1);
    })), 180_000);

  test("-Help says what it takes, -Version takes only a release's tag, and either leaves the session as it was", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* temporary();
      const source = yield* fs.readFileString(path.join(import.meta.dir, "install.ps1"));
      const served = path.join(work, "install.ps1");
      yield* fs.writeFileString(served, renderInstaller({ source, releases: "https://example.com/releases" }));
      const made = `& ([scriptblock]::Create((Get-Content -Raw '${served}')))`;
      const help = yield* powershell(`${made} -Help`);
      expect(help.output).toContain("-Version v1.2.3         the release with this tag");
      expect(help.code).toBe(0);
      const refused = yield* powershell(`try { ${made} -Version 'v1;id' } catch { "threw: $_" }; "left: $([bool](Get-Variable -Name Version -ErrorAction SilentlyContinue))"`);
      expect(refused.output).toContain("threw: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not v1;id");
      expect(refused.output).toContain("left: False");
      // A tag starts with a letter or digit, so none reads as an option.
      const dotted = yield* powershell(`try { ${made} -Version .v1 } catch { "threw: $_" }`);
      expect(dotted.output).toContain("threw: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not .v1");
      const unknown = yield* powershell(`try { ${made} -Bogus } catch { "threw: $_" }`);
      expect(unknown.output).toContain("threw: A parameter cannot be found that matches parameter name 'Bogus'.");
      // As a file it takes its arguments too.
      const file = yield* powershell(`try { & '${served}' -Version 'v1;id' } catch { "threw: $_" }`);
      expect(file.output).toContain("not v1;id");
    })), 60_000);

  test("under irm | iex it takes none of the arguments of the script or function that runs it", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* temporary();
      const source = yield* fs.readFileString(path.join(import.meta.dir, "install.ps1"));
      const served = path.join(work, "install.ps1");
      yield* fs.writeFileString(served, renderInstaller({ source, releases: "https://example.com/releases" }));
      // A script and a function of their own, with arguments the installer would act on; MINEKUBE_VERSION is refused,
      // and says so in its own words, which tells that the installer read none of theirs.
      const caller = path.join(work, "caller.ps1");
      yield* fs.writeFileString(caller, `try { Get-Content -Raw '${served}' | iex } catch { "script threw: $_" }
function Install { try { Get-Content -Raw '${served}' | iex } catch { "function threw: $_" } }
Install -Version 'v1;fn'
`);
      const result = yield* powershell(`& '${caller}' -Version 'v1;id' -Help`, { MINEKUBE_VERSION: "env;id" });
      expect(result.output).toContain("script threw: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not env;id");
      expect(result.output).toContain("function threw: MINEKUBE_VERSION must be a release's tag, such as v1.2.3, or latest, not env;id");
      expect(result.output).not.toContain("the release with this tag");
    })), 60_000);
});
