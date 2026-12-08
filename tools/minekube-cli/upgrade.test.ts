/**
 * `mk upgrade` and the update notice against stand-in releases served from here, as GitHub serves them: `latest`
 * redirects to the newest release's tag, which is its build, and each release has its SHA256SUMS, manifest and CLI
 * package. A stand-in `bun` records what it is asked to do.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Clock, Console, ConfigProvider, Effect, Exit, FileSystem, Option, type Path, Schema, type Scope } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { TestConsole } from "effect/testing";
import type { Manifest } from "./installation.ts";
import { checkEvery, newer, noticeAfter, noticeWanted, olderThan, releasesOf, upgrade } from "./upgrade.ts";

const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** What a release's manifest says, as far as these tests need. */
const manifest = (build: string, more: Partial<Manifest> = {}): Manifest => ({
  build,
  version: "0.1.0",
  versions: { graalvm: "", paper: { version: "", build: "" }, minestom: "", velocity: { version: "", build: "" }, minecraft: "", fabricLoader: "" },
  graalvm: {},
  workerd: { version: "", platforms: {} },
  files: {},
  ...more,
});

/**
 * The release `latest` served from here, made at `builtAt` (2000 unless given), needing Bun `bun`, or with `tampered`
 * sums for its package.
 */
const releases = Effect.fn("releases")(function* (given: { readonly latest: string; readonly builtAt?: number; readonly bun?: string; readonly tampered?: boolean; readonly delay?: number }) {
  const requested: Array<string> = [];
  const file = (build: string, name: string) => {
    const manifestJson = `{ "build": "${build}", "builtAt": ${given.builtAt ?? 2000}, "bun": "${given.bun ?? "1.4.4"}" }\n`;
    const tarball = `the CLI package of ${build}`;
    if (name === "manifest.json") return manifestJson;
    if (name === "minekube-cli.tgz") return tarball;
    return `${sha256(manifestJson)}  manifest.json\n${sha256(given.tampered === true ? "another file" : tarball)}  minekube-cli.tgz\n`;
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      const answer = () => {
        if (pathname === "/releases/latest") return new Response(null, { status: 302, headers: { location: `https://github.example/o/r/releases/tag/${given.latest}` } });
        const [, build = "", name = ""] = /^\/releases\/download\/([^/]+)\/(SHA256SUMS|manifest\.json|minekube-cli\.tgz)$/.exec(pathname) ?? [];
        return build === given.latest ? new Response(file(build, name)) : new Response(null, { status: 404 });
      };
      return given.delay === undefined ? answer() : Bun.sleep(given.delay).then(answer);
    } })),
    (server) => Effect.promise(() => server.stop(true)),
  );
  return { url: `http://127.0.0.1:${server.port}/releases`, requested };
});

/** Where `bun add -g` puts mk, below a stand-in Bun's folder. */
const global = ".bun/install/global/node_modules/@minekube/cli";

/**
 * A stand-in `bun` at `version` (or, once `bun upgrade` ran and `upgradable`, 1.5.0) that logs its arguments and folder,
 * and whose `add -g` installs the build the kept package names into its `global` folder, unless `stale`.
 */
const fakeBun = Effect.fn("fakeBun")(function* (directory: string, given: { readonly version: string; readonly upgradable?: boolean; readonly stale?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const bun = `${directory}/bun`;
  yield* fs.writeFileString(bun, `#!/bin/sh
here="$(dirname "$0")"
if [ "$1" = --version ]; then if [ -f "$here/upgraded" ]; then echo 1.5.0; else echo ${given.version}; fi; exit 0; fi
echo "$* in $(pwd)" >>"$here/bun.log"
if [ "$1" = upgrade ]; then ${given.upgradable === true ? 'touch "$here/upgraded"; exit 0' : "echo 'error: installed with a package manager'; exit 1"}; fi
if [ "$1" = add ]${given.stale === true ? " && false" : ""}; then
  mkdir -p "$here/${global}"
  printf '{ "build": "%s" }\n' "$(sed 's/the CLI package of //' minekube-cli.tgz)" >"$here/${global}/manifest.json"
fi
exit 0
`, { mode: 0o755 });
  return bun;
});


interface Printed {
  readonly exit: Exit.Exit<unknown, unknown>;
  readonly log: ReadonlyArray<unknown>;
  readonly error: ReadonlyArray<unknown>;
}

/** Runs `f` in a fresh folder, then `check` with how it ended and what it printed. */
const run = <A, E>(
  f: (work: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope | BunServices.BunServices | HttpClient.HttpClient>,
  check: (printed: Printed) => void,
) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const work = yield* fs.makeTempDirectoryScoped({ prefix: "mk-upgrade-" }).pipe(Effect.flatMap(fs.realPath));
    const exit = yield* Effect.exit(f(work));
    const log = yield* TestConsole.logLines;
    const error = yield* TestConsole.errorLines;
    check({ exit, log, error });
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
    Effect.provide([TestConsole.layer, FetchHttpClient.layer, BunServices.layer]),
  ));

const succeeded = (exit: Exit.Exit<unknown, unknown>) => expect(Exit.isSuccess(exit) ? "success" : globalThis.String(exit)).toBe("success");


describe("mk upgrade", () => {
  test("says when this build is the latest, and downloads nothing", () =>
    run((work) =>
      Effect.gen(function* () {
        const served = yield* releases({ latest: "aaaaaaaaaaaa" });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` });
        expect(served.requested).toEqual(["/releases/latest"]);
      }), ({ exit, log }) => {
      succeeded(exit);
      expect(log).toEqual(["mk aaaaaaaaaaaa is already the latest."]);
    }));

  test("installs a newer release as the installer does: checked against SHA256SUMS, kept, then bun add -g", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb" });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` });
        const kept = yield* fs.readFileString(`${work}/keep/minekube-cli.tgz`);
        expect(kept).toBe("the CLI package of bbbbbbbbbbbb");
        const ran = yield* fs.readFileString(`${work}/bun.log`);
        expect(ran).toBe(`add -g ./minekube-cli.tgz in ${work}/keep\n`);
        const leftover = yield* fs.exists(`${work}/keep/minekube-cli.tgz.download`);
        expect(leftover).toBe(false);
      }), ({ exit, log }) => {
      succeeded(exit);
      expect(log).toEqual(["Updated mk from aaaaaaaaaaaa to bbbbbbbbbbbb."]);
    }));

  test("installs even where it cannot record the latest for the update notice, as the installers do", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb" });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        // A Minekube home that is a file: nothing can be written in it.
        yield* fs.writeFileString(`${work}/home`, "");
        yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/home/update-check.json` });
      }), ({ exit, log }) => {
      succeeded(exit);
      expect(log).toEqual(["Updated mk from aaaaaaaaaaaa to bbbbbbbbbbbb."]);
    }));

  test("changes nothing when the package does not match the release's SHA256SUMS", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb", tampered: true });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        const failed = yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` }).pipe(Effect.flip);
        expect(failed.message).toBe(`${served.url}/download/bbbbbbbbbbbb/minekube-cli.tgz does not match ${served.url}/download/bbbbbbbbbbbb/SHA256SUMS, so mk is unchanged.`);
        const kept = yield* fs.exists(`${work}/keep/minekube-cli.tgz`);
        expect(kept).toBe(false);
        const ran = yield* fs.exists(`${work}/bun.log`);
        expect(ran).toBe(false);
      }), ({ exit }) => succeeded(exit)));

  test("says so when bun add -g left another build installed", () =>
    run((work) =>
      Effect.gen(function* () {
        const served = yield* releases({ latest: "bbbbbbbbbbbb" });
        const bun = yield* fakeBun(work, { version: "1.4.4", stale: true });
        const failed = yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` }).pipe(Effect.flip);
        expect(failed.message).toBe(`bun add -g left mk in ${work}/${global} at build none, not bbbbbbbbbbbb: run the installer to install bbbbbbbbbbbb.`);
      }), ({ exit, log }) => {
      succeeded(exit);
      expect(log).toEqual([]);
    }));

  test("upgrades a Bun older than the release needs first", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb", bun: "1.5.0" });
        const bun = yield* fakeBun(work, { version: "1.4.4", upgradable: true });
        yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` });
        const ran = yield* fs.readFileString(`${work}/bun.log`);
        expect(ran).toBe(`upgrade in ${process.cwd()}\nadd -g ./minekube-cli.tgz in ${work}/keep\n`);
      }), ({ exit, log }) => {
      succeeded(exit);
      expect(log).toEqual([
        "Bun 1.4.4 is older than 1.5.0, which mk bbbbbbbbbbbb needs: upgrading it with bun upgrade",
        "Updated mk from aaaaaaaaaaaa to bbbbbbbbbbbb.",
      ]);
    }));

  test("says what to do when it cannot upgrade a Bun too old, and installs nothing", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb", bun: "1.5.0" });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        const failed = yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` }).pipe(Effect.flip);
        expect(failed.message).toBe(`mk bbbbbbbbbbbb needs Bun 1.5.0 or newer, and ${bun} is 1.4.4: upgrade it, then run mk upgrade again.`);
        const kept = yield* fs.exists(`${work}/keep`);
        expect(kept).toBe(false);
      }), ({ exit, error }) => {
      succeeded(exit);
      expect(error).toEqual(["error: installed with a package manager"]);
    }));

  test("replaces no development build, and no mk that Bun's global install does not hold", () =>
    run((work) =>
      Effect.gen(function* () {
        const served = yield* releases({ latest: "bbbbbbbbbbbb" });
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        const dirty = yield* upgrade({ manifest: manifest("aaaaaaaaaaaa-dirty"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` }).pipe(Effect.flip);
        expect(dirty.message).toBe("mk aaaaaaaaaaaa-dirty is a development build, which mk upgrade does not replace: install a release with the installer.");
        expect(served.requested).toEqual([]);
        const elsewhere = yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: "/usr/lib/node_modules/@minekube/cli", bun, keep: `${work}/keep`, checkFile: `${work}/update-check.json` }).pipe(Effect.flip);
        expect(elsewhere.message).toBe(
          "mk in /usr/lib/node_modules/@minekube/cli was not installed with Bun's global install, which mk upgrade updates: update it the way it was installed, or install with the installer.",
        );
        expect(served.requested).toEqual(["/releases/latest"]);
      }), ({ exit }) => succeeded(exit)));

  test("updates from MINEKUBE_RELEASES, else the releases of the build's distribution, else from none", () => {
    const of = (env: Record<string, string>, dist?: string) =>
      Effect.runSync(releasesOf(manifest("aaaaaaaaaaaa", dist === undefined ? {} : { dist })).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))));
    expect(of({}, "https://github.com/minekube/minekube/releases/download")).toEqual(Option.some("https://github.com/minekube/minekube/releases"));
    expect(of({ MINEKUBE_DIST: "https://github.com/fork/minekube/releases/download/" }, "https://github.com/minekube/minekube/releases/download"))
      .toEqual(Option.some("https://github.com/fork/minekube/releases"));
    expect(of({ MINEKUBE_RELEASES: "https://example.com/releases/" }, "https://github.com/minekube/minekube/releases/download")).toEqual(Option.some("https://example.com/releases"));
    expect(of({}, "https://cdn.example.com/minekube")).toEqual(Option.none());
    expect(of({})).toEqual(Option.none());
  });

  test("compares Bun versions as the installers do", () => {
    expect(olderThan({ have: "1.4.3", want: "1.4.4" })).toBe(true);
    expect(olderThan({ have: "1.4.4", want: "1.4.4" })).toBe(false);
    expect(olderThan({ have: "1.10.0", want: "1.9.9" })).toBe(false);
    expect(olderThan({ have: "1.4.4-canary.1+abc", want: "1.4.5" })).toBe(true);
  });
});

describe("the update notice", () => {
  const UpdateCheck = Schema.fromJsonString(Schema.Struct({ latest: Schema.String, latestBuiltAt: Schema.optionalKey(Schema.Finite), checkedAt: Schema.Finite }));
  const command = Effect.andThen(Effect.sleep("10 millis"), Console.log("the command's own output"));
  const line = "mk bbbbbbbbbbbb is out (you have aaaaaaaaaaaa): mk upgrade";

  test("after the command, one line when a newer release is out; the answer kept for a day", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb" });
        const file = `${work}/home/update-check.json`;
        const notice = noticeAfter({ build: "aaaaaaaaaaaa", builtAt: 1000, releases: served.url, file });
        yield* notice(command);
        const kept = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(UpdateCheck)));
        expect([kept.latest, kept.latestBuiltAt]).toEqual(["bbbbbbbbbbbb", 2000]);
        // When the latest release was made, from its manifest: what says it is newer.
        const asked = ["/releases/latest", "/releases/download/bbbbbbbbbbbb/manifest.json"];
        expect(served.requested).toEqual(asked);
        // The next run within the day asks nothing, and says the same.
        yield* notice(command);
        expect(served.requested).toEqual(asked);
        // A day later it asks again.
        yield* fs.writeFileString(file, `{ "latest": "aaaaaaaaaaaa", "checkedAt": ${kept.checkedAt - checkEvery} }\n`);
        yield* notice(command);
        expect(served.requested).toEqual([...asked, ...asked]);
        // When the latest is the release the last check found, it knows when that was made: no manifest to read.
        yield* fs.writeFileString(file, `{ "latest": "bbbbbbbbbbbb", "latestBuiltAt": 2000, "checkedAt": ${kept.checkedAt - checkEvery} }\n`);
        yield* notice(command);
        expect(served.requested).toEqual([...asked, ...asked, "/releases/latest"]);
      }), ({ exit, log, error }) => {
      succeeded(exit);
      expect(log).toEqual(["the command's own output", "the command's own output", "the command's own output", "the command's own output"]);
      expect(error).toEqual([line, line, line, line]);
    }));

  test("after mk upgrade, nothing about the release it replaced, nor about any release older than this build", () =>
    run((work) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const served = yield* releases({ latest: "bbbbbbbbbbbb", builtAt: 2000 });
        const file = `${work}/update-check.json`;
        // aaaaaaaaaaaa, made at 1000, hears of bbbbbbbbbbbb, made at 2000.
        yield* noticeAfter({ build: "aaaaaaaaaaaa", builtAt: 1000, releases: served.url, file })(command);
        // mk upgrade installs it, and records it the latest.
        const bun = yield* fakeBun(work, { version: "1.4.4" });
        yield* upgrade({ manifest: manifest("aaaaaaaaaaaa"), releases: served.url, location: `${work}/${global}`, bun, keep: `${work}/keep`, checkFile: file });
        const recorded = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(UpdateCheck)));
        expect([recorded.latest, recorded.latestBuiltAt]).toEqual(["bbbbbbbbbbbb", 2000]);
        const requests = served.requested.length;
        // The next run, of bbbbbbbbbbbb, says nothing and asks nothing within the day.
        const upgraded = noticeAfter({ build: "bbbbbbbbbbbb", builtAt: 2000, releases: served.url, file });
        yield* upgraded(command);
        expect(served.requested.length).toBe(requests);
        // A check kept from before the upgrade, as mk kept it before it knew when releases were made (the user's case):
        // another build, of no known time, is no newer one.
        const now = yield* Clock.currentTimeMillis;
        yield* fs.writeFileString(file, `{"latest":"aaaaaaaaaaaa","checkedAt":${now}}\n`);
        yield* upgraded(command);
        // Nor one made before this build, as when the installer pinned a release newer than the latest.
        yield* fs.writeFileString(file, `{"latest":"aaaaaaaaaaaa","latestBuiltAt":1000,"checkedAt":${now}}\n`);
        yield* upgraded(command);
      }), ({ exit, error }) => {
      succeeded(exit);
      expect(error).toEqual([line]);
    }));

  test("names a release newer only when it was made later than this build", () => {
    const check = { latest: "bbbbbbbbbbbb", latestBuiltAt: 2000, checkedAt: 0 };
    expect([
      newer(check, { build: "aaaaaaaaaaaa", builtAt: 1000 }),
      newer(check, { build: "aaaaaaaaaaaa", builtAt: 3000 }),
      newer(check, { build: "bbbbbbbbbbbb", builtAt: 2000 }),
      newer({ latest: "bbbbbbbbbbbb", checkedAt: 0 }, { build: "aaaaaaaaaaaa", builtAt: 1000 }),
      // A build from before releases said when they were made is older than any that says.
      newer(check, { build: "aaaaaaaaaaaa", builtAt: undefined }),
    ]).toEqual([true, false, false, false, true]);
  });

  test("nothing when this build is the latest, and the command's failure stays its own", () =>
    run((work) =>
      Effect.gen(function* () {
        const served = yield* releases({ latest: "aaaaaaaaaaaa" });
        const failed = yield* noticeAfter({ build: "aaaaaaaaaaaa", builtAt: 1000, releases: served.url, file: `${work}/update-check.json` })(Effect.fail("refused")).pipe(Effect.flip);
        expect(failed).toBe("refused");
      }), ({ exit, error }) => {
      succeeded(exit);
      expect(error).toEqual([]);
    }));

  test("a slow check holds the command up a second at most, and is not tried again until the next is due", () =>
    run((work) =>
      Effect.gen(function* () {
        const served = yield* releases({ latest: "bbbbbbbbbbbb", delay: 5_000 });
        const file = `${work}/update-check.json`;
        const started = yield* Clock.currentTimeMillis;
        yield* noticeAfter({ build: "aaaaaaaaaaaa", builtAt: 1000, releases: served.url, file })(command);
        const ended = yield* Clock.currentTimeMillis;
        expect(ended - started).toBeLessThan(2_500);
        yield* noticeAfter({ build: "aaaaaaaaaaaa", builtAt: 1000, releases: served.url, file })(command);
        expect(served.requested).toEqual(["/releases/latest"]);
      }), ({ exit, error }) => {
      succeeded(exit);
      expect(error).toEqual([]);
    }));

  test("only for a person's run of a command: not for an agent, in CI, when turned off, or where a script reads mk", () => {
    const wanted = (args: ReadonlyArray<string>, env: Record<string, string> = {}, audience: "human" | "agent" = "human") =>
      Effect.runSync(noticeWanted({ args, audience }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))));
    expect(wanted(["dev"])).toBe(true);
    expect(wanted([])).toBe(true);
    expect(wanted(["dev"], { MINEKUBE_NO_UPDATE_CHECK: "0" })).toBe(true);
    expect(wanted(["dev"], {}, "agent")).toBe(false);
    expect(wanted(["dev"], { CI: "true" })).toBe(false);
    expect(wanted(["dev"], { MINEKUBE_NO_UPDATE_CHECK: "1" })).toBe(false);
    for (const args of [["upgrade"], ["update"], ["--version"], ["-v"], ["completions", "install"], ["--completions", "zsh"]]) expect(wanted(args)).toBe(false);
  });
});
