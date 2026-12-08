/**
 * `mk upgrade` (`mk update`) and the line that says a newer mk is out. Every release of mk is a GitHub Release tagged
 * with its build, and the newest is `latest` (`.github/workflows/ci.yml`). Builds are commit ids, which order nothing:
 * a release is newer when its manifest's `builtAt` is later than this build's, and a development build (a checkout,
 * or `-dirty`) never counts as behind. The upgrade takes the installers' steps (`install.sh`, `install.ps1`): the release's SHA256SUMS,
 * the Bun it needs, `bun add -g` of the package kept in `~/.minekube/cli`.
 */
import { homedir } from "node:os";
import { Array, Clock, Config, Console, Effect, Fiber, FileSystem, Option, Path, Schema, Stream, String } from "effect";
import { Command } from "effect/cli";
import { dual } from "effect/Function";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home, installation, type Manifest } from "./installation.ts";

export class UpgradeFailed extends Schema.TaggedError<UpgradeFailed, { readonly brand: unique symbol }>()("UpgradeFailed", { message: Schema.String }) {}

/** A build that is no release: one from a checkout with changes, `<commit>-dirty`. */
const isDevelopment = (build: string) => String.endsWith("-dirty")(build);

/**
 * The GitHub releases this build updates from: MINEKUBE_RELEASES, as the installers read it, else the releases its
 * distribution is part of (MINEKUBE_DIST, else the manifest's `dist`, `<releases>/download`). A fork or a self-hosted
 * distribution names its own; none when neither says.
 */
export const releasesOf = Effect.fn("releasesOf")(function* (manifest: Manifest) {
  const configured = yield* Config.option(Config.String("MINEKUBE_RELEASES"));
  if (Option.isSome(configured)) return Option.some(String.replace(/\/+$/, "")(configured.value));
  const distribution = yield* Config.option(Config.String("MINEKUBE_DIST"));
  const dist = Option.orElse(distribution, () => Option.fromUndefinedOr(manifest.dist));
  return Option.flatMap(dist, (url) => {
    const trimmed = String.replace(/\/+$/, "")(url);
    return String.endsWith("/download")(trimmed) ? Option.some(String.slice(0, -"/download".length)(trimmed)) : Option.none();
  });
}, Effect.orDie);

/** A release's tag, as GitHub's `<releases>/tag/<tag>` names it. */
const tagged = /\/releases\/tag\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

/**
 * The build of the newest release, from where `<releases>/latest` redirects: the release page, not GitHub's REST API,
 * which answers 60 requests an hour for an address that many people may share.
 */
export const latestBuild = (releases: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const url = `${releases}/latest`;
    const response = yield* client.execute(HttpClientRequest.head(url).pipe(HttpClientRequest.setHeader("User-Agent", "minekube-cli"))).pipe(
      Effect.mapError((error) => UpgradeFailed.make({ message: `mk cannot reach ${url}: ${error.message}` })),
    );
    const location = response.headers.location ?? "";
    const tag = tagged.exec(location)?.[1];
    if (response.status < 300 || response.status >= 400 || tag === undefined) {
      return yield* UpgradeFailed.make({ message: `${url} names no release (HTTP ${response.status}).` });
    }
    return tag;
  }).pipe(
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(UpgradeFailed.make({ message: `${releases}/latest did not answer within 30 seconds.` })) }),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

/** One file of a release, whole, refused past `limit` bytes. */
const download = (url: string, limit: number) =>
  Effect.gen(function* () {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")), HttpClient.filterStatusOk);
    const response = yield* client.get(url);
    let received = 0;
    return yield* response.stream.pipe(
      Stream.mapEffect((chunk) => {
        received += chunk.length;
        return received > limit ? Effect.fail(UpgradeFailed.make({ message: `${url} is larger than ${limit} bytes.` })) : Effect.succeed(chunk);
      }),
      Stream.mkUint8Array,
    );
  }).pipe(Effect.catchTag("HttpClientError", (error) => Effect.fail(UpgradeFailed.make({ message: `mk cannot download ${url}: ${error.message}` }))));

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** The release's manifest, as far as an upgrade reads it: its build, when it was made, and the oldest Bun it runs on. */
const ReleaseManifest = Schema.fromJsonString(Schema.Struct({ build: Schema.String, builtAt: Schema.optional(Schema.Finite), bun: Schema.optional(Schema.String) }));

/** When the release `build` was made (its manifest's `builtAt`), for the notice to know it is newer; none for a release that does not say. */
const releasedAt = (releases: string, build: string) =>
  download(`${releases}/download/${build}/manifest.json`, 1 << 22).pipe(
    Effect.flatMap((bytes) => Schema.decodeEffect(ReleaseManifest)(new TextDecoder().decode(bytes))),
    Effect.mapError(() => UpgradeFailed.make({ message: `${releases}/download/${build}/manifest.json is no manifest of a release of mk.` })),
    Effect.flatMap((manifest) => (manifest.build === build ? Effect.succeed(manifest.builtAt) : Effect.fail(UpgradeFailed.make({ message: `${releases}/download/${build}/manifest.json is of build ${manifest.build}.` })))),
  );

/** Whether Bun version `have` is older than `want`, major.minor.patch, any -prerelease or +build left out. */
export const olderThan = ({ have, want }: { readonly have: string; readonly want: string }) => {
  const parts = (version: string) => Array.map(String.split(".")(String.replace(/[-+].*$/, "")(version)), (part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(have), parts(want)];
  for (const index of [0, 1, 2]) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
};

/** Where `bun add -g` puts packages: mk is there when an installer, or `bun add -g`, installed it. */
const inBunGlobal = (location: string) => String.includes("/install/global/node_modules/")(String.replaceAll("\\", "/")(location));

/** What an upgrade works with: where this mk runs from, the Bun that installs, and where the package is kept. */
export interface UpgradeOptions {
  readonly manifest: Manifest;
  readonly releases: string;
  /** The folder of this mk's code. */
  readonly location: string;
  /** The Bun executable that runs mk. */
  readonly bun: string;
  /** Where the CLI's package stays, as the installers keep it: Bun's global install refers to it. */
  readonly keep: string;
  /** Where the update notice keeps its last check (`update-check.json`): the upgrade records what it found there. */
  readonly checkFile: string;
}

/**
 * Installs the newest release in place of this one, as the installers do: the release's SHA256SUMS, its manifest
 * for the build and the Bun it needs (upgraded with `bun upgrade` when older), then its package, kept and added with
 * `bun add -g`. Nothing changes when this build is the newest, or when anything does not match.
 */
export const upgrade = Effect.fn("upgrade")(function* (options: UpgradeOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { manifest, releases } = options;
  if (isDevelopment(manifest.build)) {
    return yield* UpgradeFailed.make({ message: `mk ${manifest.build} is a development build, which mk upgrade does not replace: install a release with the installer.` });
  }
  const latest = yield* latestBuild(releases);
  const checkedAt = yield* Clock.currentTimeMillis;
  if (latest === manifest.build) {
    yield* Effect.ignore(record(options.checkFile, { latest, checkedAt }));
    yield* Console.log(`mk ${manifest.build} is already the latest.`);
    return;
  }
  if (!inBunGlobal(options.location)) {
    return yield* UpgradeFailed.make({
      message: `mk in ${options.location} was not installed with Bun's global install, which mk upgrade updates: update it the way it was installed, or install with the installer.`,
    });
  }
  const base = `${releases}/download/${latest}`;
  const sumsBytes = yield* download(`${base}/SHA256SUMS`, 1 << 20);
  const sums = new TextDecoder().decode(sumsBytes);
  const sumOf = (name: string) =>
    Effect.fromOption(Option.fromUndefinedOr(new RegExp(`^([0-9a-f]{64}) {2}${String.replaceAll(".", "\\.")(name)}$`, "m").exec(sums)?.[1])).pipe(
      Effect.mapError(() => UpgradeFailed.make({ message: `${base}/SHA256SUMS has no ${name}.` })),
    );
  const verified = Effect.fn("verified")(function* (name: string, limit: number) {
    const want = yield* sumOf(name);
    const bytes = yield* download(`${base}/${name}`, limit);
    if (sha256(bytes) !== want) return yield* UpgradeFailed.make({ message: `${base}/${name} does not match ${base}/SHA256SUMS, so mk is unchanged.` });
    return bytes;
  });
  const next = yield* verified("manifest.json", 1 << 22).pipe(
    Effect.flatMap((bytes) => Schema.decodeEffect(ReleaseManifest)(new TextDecoder().decode(bytes))),
    Effect.catchTag("SchemaError", () => Effect.fail(UpgradeFailed.make({ message: `${base}/manifest.json is no manifest of a release of mk.` }))),
  );
  if (next.build !== latest) return yield* UpgradeFailed.make({ message: `${base}/manifest.json is of build ${next.build}, not ${latest}.` });

  /** What `bun` prints, and whether it succeeded. */
  const bun = (args: ReadonlyArray<string>, cwd?: string) =>
    Effect.scoped(Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(options.bun, args, { stdin: "ignore", ...(cwd === undefined ? {} : { cwd }) }));
      const output = yield* handle.all.pipe(Stream.decodeText(), Stream.mkString);
      return { output, ok: (yield* handle.exitCode) === 0 };
    })).pipe(Effect.mapError((error) => UpgradeFailed.make({ message: `mk cannot run ${options.bun}: ${error.message}` })));
  const bunVersion = Effect.map(bun(["--version"]), ({ output }) => String.trim(output));
  if (next.bun !== undefined) {
    const floor = next.bun;
    if (olderThan({ have: yield* bunVersion, want: floor })) {
      yield* Console.log(`Bun ${yield* bunVersion} is older than ${floor}, which mk ${latest} needs: upgrading it with bun upgrade`);
      const upgraded = yield* bun(["upgrade"]);
      const have = yield* bunVersion;
      if (olderThan({ have, want: floor })) {
        if (!upgraded.ok) yield* Console.error(String.trim(upgraded.output));
        return yield* UpgradeFailed.make({ message: `mk ${latest} needs Bun ${floor} or newer, and ${options.bun} is ${have}: upgrade it, then run mk upgrade again.` });
      }
    }
  }

  const tarball = yield* verified("minekube-cli.tgz", 1 << 28);
  yield* fs.makeDirectory(options.keep, { recursive: true });
  const partial = path.join(options.keep, "minekube-cli.tgz.download");
  yield* fs.writeFile(partial, tarball);
  yield* fs.rename(partial, path.join(options.keep, "minekube-cli.tgz"));
  // As ./minekube-cli.tgz, the way Bun reads a tarball on any drive; its output only when it fails.
  const added = yield* bun(["add", "-g", "./minekube-cli.tgz"], options.keep);
  if (!added.ok) {
    yield* Console.error(String.trim(added.output));
    return yield* UpgradeFailed.make({ message: `bun add -g ${path.join(options.keep, "minekube-cli.tgz")} failed, so mk may still be ${manifest.build}.` });
  }
  // What Bun's global install holds now, as the next mk reads it: only that build counts as updated.
  const installed = yield* fs.readFileString(path.join(options.location, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(ReleaseManifest)),
    Effect.map(({ build }) => build),
    Effect.orElseSucceed(() => "none"),
  );
  if (installed !== latest) {
    return yield* UpgradeFailed.make({ message: `bun add -g left mk in ${options.location} at build ${installed}, not ${latest}: run the installer to install ${latest}.` });
  }
  // The latest as of now, so the next run's notice does not name the release this one replaced. Installed either way:
  // a Minekube home it cannot write fails nothing, as with the installers.
  yield* Effect.ignore(record(options.checkFile, { latest, checkedAt, ...(next.builtAt === undefined ? {} : { latestBuiltAt: next.builtAt }) }));
  yield* Console.log(`Updated mk from ${manifest.build} to ${latest}.`);
}, Effect.catchTag("PlatformError", (error) => Effect.fail(UpgradeFailed.make({ message: error.message }))));

export const upgradeCommand = Command.make("upgrade", {}, () =>
  Effect.gen(function* () {
    const current = yield* installation;
    if (current._tag === "Checkout") return yield* UpgradeFailed.make({ message: "This mk runs from a checkout of the Minekube repository: git pull updates it." });
    const releases = yield* releasesOf(current.manifest);
    if (Option.isNone(releases)) return yield* UpgradeFailed.make({ message: "This mk names no releases to update from: set MINEKUBE_RELEASES to them, such as https://github.com/<owner>/<repo>/releases." });
    const path = yield* Path.Path;
    const minekubeHome = yield* home;
    yield* upgrade({
      manifest: current.manifest,
      releases: releases.value,
      location: import.meta.dirname,
      bun: process.execPath,
      keep: path.join(homedir(), ".minekube", "cli"),
      checkFile: path.join(minekubeHome, "update-check.json"),
    });
  })
).pipe(
  Command.withAlias("update"),
  Command.withShortDescription("Install the latest release of mk"),
  Command.withDescription(
    "Install the latest release of mk in place of this one, as the installer does: checked against the release's SHA256SUMS, with the Bun it needs. " +
      "Nothing changes when this is the latest. Running the installer again does the same. " +
      "The releases are MINEKUBE_RELEASES, else those this build was released in.",
  ),
  Command.withExamples([{ command: "mk upgrade", description: "Install the latest release" }]),
);

/** How long a release check counts: one a day at most. */
export const checkEvery = 20 * 60 * 60 * 1000;

/**
 * The last release check: the latest build then, when that was made (`latestBuiltAt`, from its manifest), and when it
 * was checked. `mk upgrade` and the installers record what they installed.
 */
const UpdateCheck = Schema.Struct({ latest: Schema.String, latestBuiltAt: Schema.optionalKey(Schema.Finite), checkedAt: Schema.Finite });
type UpdateCheck = typeof UpdateCheck.Type;
const UpdateCheckJson = Schema.fromJsonString(UpdateCheck);

/** Keeps `check` in `file`, for the next run's notice. */
const record = (file: string, check: UpdateCheck) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const json = yield* Schema.encodeEffect(UpdateCheckJson)(check);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, `${json}\n`);
  });

/**
 * Whether `check` names a release newer than the build `build`, made at `builtAt`: made later, as its manifest says.
 * Another build alone is no newer one: an upgrade, the installer or a pinned release may run a build newer than the
 * check knew, and a check that does not know when its build was made says nothing.
 */
export const newer: {
  (build: Build): (check: UpdateCheck) => boolean;
  (check: UpdateCheck, build: Build): boolean;
} = dual(2, (check: UpdateCheck, build: Build): boolean =>
  check.latest !== build.build && check.latestBuiltAt !== undefined && (build.builtAt === undefined || check.latestBuiltAt > build.builtAt));

/** A build of mk and when it was made, as its manifest says. */
type Build = { readonly build: string; readonly builtAt: number | undefined };

/** Whether this run says when a newer mk is out: a person runs it, not CI, not turned off, and not for a script's sake. */
export const noticeWanted = Effect.fn("noticeWanted")(function* (given: { readonly args: ReadonlyArray<string>; readonly audience: "human" | "agent" }) {
  if (given.audience !== "human") return false;
  const ci = yield* Config.option(Config.String("CI"));
  if (Option.isSome(ci)) return false;
  const off = yield* Config.option(Config.String("MINEKUBE_NO_UPDATE_CHECK"));
  if (Option.isSome(off) && !Array.contains(["0", "false", "no", "off"], String.toLowerCase(off.value))) return false;
  // Not where a script reads what mk prints, such as the installer (--version) and a shell's profile (--completions).
  return !Array.some(given.args, (arg) => Array.contains(["upgrade", "update", "--version", "-v", "completions", "--completions"], arg));
}, Effect.orDie);

/**
 * Runs `program`, then says on stderr when the latest release is newer than `build` (`newer`), in one line. A release check
 * is due a day after the last: it runs next to the command, which it never holds up for more than a second after its
 * own work, and its answer is kept in `file` for the next run. A check that fails is not tried again until the next
 * one is due.
 */
export const noticeAfter = (given: { readonly build: string; readonly builtAt: number | undefined; readonly releases: string; readonly file: string }) =>
<A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const saved = yield* fs.readFileString(given.file).pipe(Effect.flatMap(Schema.decodeEffect(UpdateCheckJson)), Effect.option);
    const now = yield* Clock.currentTimeMillis;
    const refresh = Effect.gen(function* () {
      if (Option.isSome(saved) && now - saved.value.checkedAt < checkEvery) return saved;
      // Kept first, so a check that fails or runs out of time waits for the next one due.
      yield* record(given.file, Option.match(saved, { onNone: () => ({ latest: given.build, checkedAt: now }), onSome: (check) => ({ ...check, checkedAt: now }) }));
      const latest = yield* latestBuild(given.releases);
      // When it was made, only for another build than this one: that is what says it is newer. Known already when the
      // last check found the same release; else from its manifest, once the latest is kept, so a check cut short
      // while it reads that loses no more than the time.
      const before = Option.flatMap(saved, (check) => (check.latest === latest ? Option.fromUndefinedOr(check.latestBuiltAt) : Option.none()));
      const known = (latestBuiltAt: number | undefined): UpdateCheck => (latestBuiltAt === undefined ? { latest, checkedAt: now } : { latest, latestBuiltAt, checkedAt: now });
      yield* record(given.file, known(Option.getOrUndefined(before)));
      const latestBuiltAt = latest === given.build || Option.isSome(before) ? Option.getOrUndefined(before) : yield* releasedAt(given.releases, latest);
      const check = known(latestBuiltAt);
      yield* record(given.file, check);
      return Option.some(check);
    }).pipe(Effect.orElseSucceed(() => saved));
    const running = yield* Effect.forkChild(refresh);
    const exit = yield* Effect.exit(program);
    const check = yield* Fiber.join(running).pipe(Effect.timeoutOption("1 second"), Effect.map(Option.getOrElse(() => saved)));
    yield* Fiber.interrupt(running);
    if (Option.isSome(check) && newer(check.value, given)) yield* Console.error(`mk ${check.value.latest} is out (you have ${given.build}): mk upgrade`);
    return yield* exit;
  });

/** `noticeAfter` for a release of mk run by a person, in `update-check.json` of the Minekube home (`noticeWanted`). */
export const withUpdateNotice = (given: { readonly args: ReadonlyArray<string>; readonly audience: "human" | "agent" }) =>
<A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const current = yield* installation;
    if (current._tag === "Checkout" || isDevelopment(current.manifest.build) || !(yield* noticeWanted(given))) return yield* program;
    const releases = yield* releasesOf(current.manifest);
    if (Option.isNone(releases)) return yield* program;
    const path = yield* Path.Path;
    const minekubeHome = yield* home;
    return yield* noticeAfter({ build: current.manifest.build, builtAt: current.manifest.builtAt, releases: releases.value, file: path.join(minekubeHome, "update-check.json") })(program);
  });
