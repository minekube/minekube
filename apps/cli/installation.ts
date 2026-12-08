import { type DevAddresses, devAddresses } from "@minekube/alchemy/DevSlot";
import { Config, Console, Effect, FileSystem, Option, Path, Schedule, Schema, Stream, String } from "effect";
import { CliError } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { gradleProperties } from "./properties.ts";
import { step } from "./steps.ts";

/**
 * Where this CLI runs from and what it fetches. From a Minekube checkout it builds the runtimes with Gradle,
 * reads the pinned versions from the repo and keeps its state in the repo's `.dev`. A release (the package
 * `bun run dist` builds) carries `manifest.json` next to its code instead: the versions it runs, and the
 * files of its distribution with their SHA-256 (runtime jars, SDK packages, the relays and the local API bundle), which
 * it downloads from MINEKUBE_DIST into `~/.minekube` when they are not there whole yet.
 * The manifest decides: a checkout never has one.
 */

const Pinned = Schema.Struct({ version: Schema.String, build: Schema.String });

/** The versions a CLI runs: one set per checkout or release, so the runtimes and the platforms always match. */
export const Versions = Schema.Struct({
  /** Oracle GraalVM, as `mise.toml` pins it for the checkout. */
  graalvm: Schema.String,
  paper: Pinned,
  /** Minestom's release on Maven Central, which has no builds. */
  minestom: Schema.String,
  velocity: Pinned,
  minecraft: Schema.String,
  fabricLoader: Schema.String,
});
export type Versions = typeof Versions.Type;

const Download = Schema.Struct({ url: Schema.String, sha256: Schema.String, size: Schema.Finite });

/** workerd for one platform: its npm package's tarball, with the SHA-512 npm keeps for it. */
const WorkerdDownload = Schema.Struct({ url: Schema.String, sha512: Schema.String, size: Schema.Finite });

export const Manifest = Schema.Struct({
  /** The build, `<commit>` or `<commit>-dirty`: the folder of its files in the distribution. */
  build: Schema.String,
  /**
   * When the build's commit was made, in milliseconds since 1970: what orders releases, whose builds are commit ids.
   * A release made before it was kept has none.
   */
  builtAt: Schema.optional(Schema.Finite),
  version: Schema.String,
  /** The oldest Bun this build runs on, as its package's `engines.bun` says: `mk upgrade` to it upgrades Bun first. */
  bun: Schema.optional(Schema.String),
  /** The distribution this build was made for; MINEKUBE_DIST overrides it. */
  dist: Schema.optional(Schema.String),
  /** The Minekube API this build talks to by default; without it, the local one. `--api` and MINEKUBE_API override it. */
  api: Schema.optional(Schema.String),
  /** Other APIs `--api` and MINEKUBE_API know by name, such as `staging`. */
  apis: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  versions: Versions,
  /** GraalVM by platform (`macos-aarch64`, `linux-x86_64`, …), with the vendor's SHA-256. */
  graalvm: Schema.Record(Schema.String, Download),
  /** The workerd release the local API runs in (`minekube-api.json`), by platform, from npm. */
  workerd: Schema.Struct({ version: Schema.String, platforms: Schema.Record(Schema.String, WorkerdDownload) }),
  /** The distribution's files by name, in `<dist>/<build>/`. */
  files: Schema.Record(Schema.String, Schema.Struct({ sha256: Schema.String, size: Schema.Finite })),
});
export type Manifest = typeof Manifest.Type;
const ManifestJson = Schema.fromJsonString(Manifest);

export type Installation =
  | { readonly _tag: "Checkout"; readonly root: string }
  | { readonly _tag: "Release"; readonly manifest: Manifest };

export const installation: Effect.Effect<Installation, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(import.meta.dirname, "manifest.json");
  if (!(yield* fs.exists(file))) return { _tag: "Checkout", root: path.resolve(import.meta.dirname, "../..") } as const;
  const json = yield* fs.readFileString(file);
  return { _tag: "Release", manifest: yield* Schema.decodeEffect(ManifestJson)(json) } as const;
}).pipe(Effect.orDie);

/**
 * The Minekube home: the dev server (`server`), the dev network (`network`), clients (`clients`), the
 * Minecraft client cache (`minecraft`) and the downloads (`cache`). MINEKUBE_HOME if set, else `.dev` in a
 * checkout, else `~/.minekube`.
 */
export const home: Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("MINEKUBE_HOME"));
  if (Option.isSome(configured)) return path.resolve(configured.value);
  const current = yield* installation;
  return current._tag === "Checkout" ? path.join(current.root, ".dev") : path.join(homedir(), ".minekube");
}).pipe(Effect.orDie);

/** A flag's default from the addresses of the dev slot MINEKUBE_DEV_SLOT names; one that names no slot fails the command. */
export const slotDefault = <A>(pick: (addresses: DevAddresses) => A) =>
  Effect.mapBoth(devAddresses, { onSuccess: pick, onFailure: (error) => CliError.ValidationError.make({ message: error.message }) });

/** The versions a checkout pins: Gradle properties for the platforms, `mise.toml` for GraalVM. */
export const checkoutVersions = Effect.fn("checkoutVersions")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paper = yield* gradleProperties("paper", ["paperVersion", "paperBuild"]);
  const velocity = yield* gradleProperties("velocity", ["velocityVersion", "velocityBuild"]);
  const minestom = yield* gradleProperties("minestom", ["minestomVersion"]);
  const client = yield* gradleProperties("fabric", ["minecraftVersion", "fabricLoaderVersion"]);
  const mise = yield* fs.readFileString(path.join(root, "mise.toml"));
  const graalvm = /^java = "oracle-graalvm-(.+)"$/m.exec(mise)?.[1];
  if (graalvm === undefined) return yield* DownloadFailed.make({ what: "GraalVM", reason: "mise.toml pins no oracle-graalvm" });
  return {
    graalvm,
    paper: { version: paper.paperVersion, build: paper.paperBuild },
    minestom: minestom.minestomVersion,
    velocity: { version: velocity.velocityVersion, build: velocity.velocityBuild },
    minecraft: client.minecraftVersion,
    fabricLoader: client.fabricLoaderVersion,
  } satisfies Versions;
});

/** The versions this CLI runs. */
export const versions = Effect.flatMap(installation, (current) =>
  current._tag === "Release" ? Effect.succeed(current.manifest.versions) : checkoutVersions(current.root));

/** This machine as the manifest and the runtimes' `natives/` name it: `<os>-<arch>`. */
export const platform = `${process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux"}-${
  process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch
}`;

export class DownloadFailed extends Schema.TaggedError<DownloadFailed, { readonly brand: unique symbol }>()("DownloadFailed", { what: Schema.String, reason: Schema.String }) {
  override get message() {
    return `${this.what}: ${this.reason}`;
  }
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

/** What a download must hash to: its SHA-256 or SHA-512, in hex. */
export type Checksum = { readonly sha256: string } | { readonly sha512: string };

const algorithmOf = (checksum: Checksum) => ("sha256" in checksum ? ["sha256", checksum.sha256] as const : ["sha512", checksum.sha512] as const);

/** The hash of `file` as `checksum` names it, in hex. */
const hashOf = Effect.fn("hashOf")(function* (file: string, checksum: Checksum) {
  const fs = yield* FileSystem.FileSystem;
  const hasher = new Bun.CryptoHasher(algorithmOf(checksum)[0]);
  yield* Stream.runForEach(fs.stream(file), (chunk) => Effect.sync(() => hasher.update(chunk)));
  return hasher.digest("hex");
});

/** Whether `file` is there whole: `size` bytes that hash to `checksum`. */
const verified = Effect.fn("verified")(function* (file: string, checksum: Checksum, size: number) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file).pipe(Effect.option);
  if (Option.isNone(info) || Number(info.value.size) !== size) return false;
  return (yield* hashOf(file, checksum)) === algorithmOf(checksum)[1];
});

/**
 * Downloads `url` to `file` unless it is there whole (`size` bytes that hash to `checksum`, checked on every use, so
 * a file cut short by a crash is fetched again), streamed into a file beside it that is checked, synced to disk and
 * only then renamed: a file with the name is always whole. A download longer than `size` stops at once. Two
 * processes may fetch the same file at the same time: each renames its own whole copy. `url` is needed only to
 * download, so a whole file in the cache needs no distribution.
 */
export const fetchVerified = Effect.fn("fetchVerified")(function* (what: string, url: Effect.Effect<string, DownloadFailed>, file: string, checksum: Checksum, size: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(file)) {
    if (yield* verified(file, checksum, size)) return file;
    yield* Console.log(`${what} in the cache is cut short or changed: downloading it again`);
  }
  const from = yield* url;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
  const [algorithm, expected] = algorithmOf(checksum);
  const hasher = new Bun.CryptoHasher(algorithm);
  // Written beside its final place, into a file of its own that goes when the download ends, however it ends.
  yield* Effect.gen(function* () {
    const partial = yield* fs.makeTempFileScoped({ directory: path.dirname(file), prefix: ".download-" });
    const handle = yield* fs.open(partial, { flag: "w" });
    const failed = (cause: unknown) => DownloadFailed.make({ what, reason: `${from}: ${globalThis.String(cause)}` });
    const response = yield* client.get(from).pipe(Effect.mapError(failed));
    let received = 0;
    yield* Stream.runForEach(Stream.mapError(response.stream, failed), (chunk) => {
      received += chunk.length;
      if (received > size) return Effect.fail(DownloadFailed.make({ what, reason: `${from} sends more than the ${size} bytes it has` }));
      hasher.update(chunk);
      return handle.writeAll(chunk).pipe(Effect.mapError(failed));
    });
    if (received !== size) return yield* DownloadFailed.make({ what, reason: `${from} sent ${received} bytes, expected ${size}` });
    const actual = hasher.digest("hex");
    if (actual !== expected) return yield* DownloadFailed.make({ what, reason: `${from} has ${algorithm} ${actual}, expected ${expected}` });
    yield* handle.sync;
    yield* fs.rename(partial, file);
  }).pipe(Effect.scoped, step({ title: `Download ${what} (${megabytes(size)})` }));
  return file;
});

/**
 * The tar that unpacks archives: on Windows the one Windows ships (bsdtar), not the GNU tar of Git for Windows that
 * may come first on the PATH and reads `C:\…` as a remote host.
 */
export const tarExecutable = Effect.map(Config.String("SystemRoot").pipe(Config.withDefault("C:\\Windows")), (systemRoot) =>
  process.platform === "win32" ? `${systemRoot}\\System32\\tar.exe` : "tar");

/**
 * Renames `from` to `to`, on Windows trying again for up to 10 s while the system holds a file in it: a virus scanner
 * opens every file `bun install` or an unpacked archive just wrote, and until it is done renaming the folder fails.
 * A folder already at `to` fails the same way there, for good, so then it fails at once.
 */
export const renameSettled = Effect.fn("renameSettled")(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const attempt = fs.rename(from, to).pipe(Effect.catch((error) =>
    Effect.flatMap(fs.exists(to).pipe(Effect.orElseSucceed(() => true)), (there) => {
      const scanned = error.reason._tag === "PermissionDenied" || error.reason._tag === "Busy";
      return Effect.fail({ error, held: process.platform === "win32" && scanned && !there });
    })));
  yield* attempt.pipe(
    Effect.retry({ while: (failed) => failed.held, schedule: Schedule.exponential("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" })) }),
    Effect.mapError((failed) => failed.error),
  );
});

/**
 * Flushes every file under `directory` to disk, so a crash after it is moved into place leaves no file cut short.
 * A file the system will not flush through a read handle (Windows flushes only writable ones) is left as it is.
 */
const syncTree = Effect.fn("syncTree")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory, { recursive: true });
  yield* Effect.forEach(entries, (entry) =>
    Effect.gen(function* () {
      const file = path.join(directory, entry);
      const info = yield* fs.stat(file);
      if (info.type !== "File") return;
      const handle = yield* fs.open(file, { flag: "r" });
      yield* handle.sync;
    }).pipe(Effect.scoped, Effect.ignore), { concurrency: 16, discard: true });
});

/**
 * Installs an archive's content as the directory `target` unless `ready` (a file in it) is there: downloaded and
 * unpacked in a directory of its own beside it, which goes however the install ends, and `inside` the unpacked
 * archive moved to `target` at once, so `target` is always whole. Two processes may install it at the same time:
 * the first move wins, and the other finds `ready` and uses that.
 */
export const installArchive = Effect.fn("installArchive")(function* (options: {
  readonly what: string;
  readonly url: string;
  readonly checksum: Checksum;
  readonly size: number;
  readonly target: string;
  /** The file in `target` that marks it installed, relative to it. */
  readonly ready: string;
  /** Which directory of the unpacked archive becomes `target`. */
  readonly inside: (unpacked: string) => Effect.Effect<string, DownloadFailed, FileSystem.FileSystem | Path.Path>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ready = path.join(options.target, options.ready);
  if (yield* fs.exists(ready)) return ready;
  const parent = path.dirname(options.target);
  yield* fs.makeDirectory(parent, { recursive: true });
  return yield* Effect.gen(function* () {
    const scratch = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".install-" });
    const archive = yield* fetchVerified(options.what, Effect.succeed(options.url), path.join(scratch, path.basename(new URL(options.url).pathname)), options.checksum, options.size);
    const unpacked = path.join(scratch, "unpacked");
    yield* fs.makeDirectory(unpacked);
    const tar = yield* tarExecutable;
    const code = yield* spawner.exitCode(ChildProcess.make(tar, ["-xf", archive, "-C", unpacked], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
    if (code !== 0) return yield* DownloadFailed.make({ what: options.what, reason: `tar could not unpack ${archive}` });
    yield* syncTree(unpacked);
    const content = yield* options.inside(unpacked);
    if (!(yield* fs.exists(path.join(content, options.ready)))) {
      return yield* DownloadFailed.make({ what: options.what, reason: `${archive} has no ${options.ready}` });
    }
    // Another process may have moved its own copy there first: then that one is used.
    const moved = yield* renameSettled(content, options.target).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
    if (!moved && !(yield* fs.exists(ready))) return yield* DownloadFailed.make({ what: options.what, reason: `could not move it to ${options.target}` });
    return ready;
  }).pipe(Effect.scoped);
});

export class UnsupportedLinux extends Schema.TaggedError<UnsupportedLinux, { readonly brand: unique symbol }>()("UnsupportedLinux", { what: Schema.String, minimum: Schema.String, found: Schema.String }) {
  override get message() {
    return `${this.what} needs a Linux with glibc ${this.minimum} or newer; this one has ${this.found}`;
  }
}

/** The glibc version of this Linux (`getconf GNU_LIBC_VERSION`), or none: musl, or no glibc to ask. */
const glibcVersion = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* spawner.string(ChildProcess.make("getconf", ["GNU_LIBC_VERSION"], { stdin: "ignore", stderr: "ignore" })).pipe(Effect.option);
  return Option.flatMap(output, (text) => Option.fromNullishOr(/glibc (\d+)\.(\d+)/.exec(text))).pipe(
    Option.map((match) => [Number(match[1]), Number(match[2])] as const),
  );
});

/** Fails unless this machine runs `what`, a binary linked against glibc `minimum` (`[major, minor]`), where it is Linux. */
export const requireGlibc = Effect.fn("requireGlibc")(function* (what: string, minimum: readonly [number, number]) {
  if (!String.startsWith(platform, "linux")) return;
  const found = yield* glibcVersion;
  const [major, minor] = minimum;
  if (Option.isNone(found)) return yield* UnsupportedLinux.make({ what, minimum: `${major}.${minor}`, found: "no glibc (musl, as on Alpine?)" });
  const [hasMajor, hasMinor] = found.value;
  if (hasMajor < major || (hasMajor === major && hasMinor < minor)) {
    return yield* UnsupportedLinux.make({ what, minimum: `${major}.${minor}`, found: `glibc ${hasMajor}.${hasMinor}` });
  }
});

/** Where this release's files are: MINEKUBE_DIST (or the manifest's `dist`), then the build's folder. */
export const distribution = Effect.fn("distribution")(function* (manifest: Manifest) {
  const configured = yield* Config.option(Config.String("MINEKUBE_DIST")).pipe(Effect.orDie);
  const base = Option.getOrUndefined(configured) ?? manifest.dist;
  if (base === undefined) {
    return yield* DownloadFailed.make({ what: "The Minekube distribution", reason: "set MINEKUBE_DIST to its URL" });
  }
  return `${String.replace(base, /\/+$/, "")}/${manifest.build}`;
});

/** A file of this release's distribution, downloaded into the cache and verified by the manifest's SHA-256. */
export const releaseFile = Effect.fn("releaseFile")(function* (manifest: Manifest, name: string) {
  const path = yield* Path.Path;
  const entry = manifest.files[name];
  if (entry === undefined) return yield* DownloadFailed.make({ what: name, reason: `not in the manifest of build ${manifest.build}` });
  const root = yield* home;
  const url = Effect.map(distribution(manifest), (base) => `${base}/${name}`);
  return yield* fetchVerified(name, url, path.join(root, "cache", manifest.build, name), { sha256: entry.sha256 }, entry.size);
});

/**
 * The SDK packages a new project gets, with the part that needs them: from a checkout packed as `bun publish`
 * would ship them, from a release its distribution's tarballs (`bun run dist` packs the same). The template
 * names each `file:./vendor/<tarball>`; from a checkout the project gets it named by its content hash, so Bun
 * resolves new SDK contents instead of reusing a cached tarball the lockfile pins by integrity.
 */
export const sdkPackages: ReadonlyArray<{ readonly name: string; readonly directory: string; readonly tarball: string; readonly part?: "game" | "proxy" }> = [
  { name: "@minekube/runtime", directory: "packages/sdk/runtime", tarball: "minekube-runtime.tgz" },
  { name: "@minekube/paper", directory: "packages/sdk/paper", tarball: "minekube-paper.tgz", part: "game" },
  { name: "@minekube/minestom", directory: "packages/sdk/minestom", tarball: "minekube-minestom.tgz" },
  { name: "@minekube/velocity", directory: "packages/sdk/velocity", tarball: "minekube-velocity.tgz", part: "proxy" },
  { name: "@minekube/network", directory: "packages/platform/network", tarball: "minekube-network.tgz" },
  { name: "@minekube/oxlint", directory: "packages/sdk/oxlint", tarball: "minekube-oxlint.tgz" },
  // Stamped with the API the release is made for (`stamp.ts`), the default of its stacks.
  { name: "@minekube/alchemy", directory: "packages/sdk/alchemy", tarball: "minekube-alchemy.tgz" },
];

/**
 * The Minekube jars: the runtimes, and the type generator `mk` runs without a server (`mk types`). Each is built by
 * a Gradle project in a checkout (`apps/runtimes/<project>`), and is a file of the distribution in a release.
 */
export const runtimes = {
  "paper-runtime": { project: "paper", jar: "minekube-paper-runtime.jar", task: "jar" },
  "velocity-runtime": { project: "velocity", jar: "minekube-velocity-runtime.jar", task: "jar" },
  "minestom-runtime": { project: "minestom", jar: "minekube-minestom-runtime.jar", task: "jar" },
  "fabric-runtime": { project: "fabric", jar: "minekube-fabric-runtime.jar", task: "build" },
  // What a client playing as an account starts with: its token on standard input, not its command line.
  "client-launch": { project: "fabric", jar: "minekube-client-launch.jar", task: "launchJar" },
  typegen: { project: "paper", jar: "minekube-typegen.jar", task: "typegenJar" },
} as const;
export type Runtime = keyof typeof runtimes;

/**
 * Runs `command` (whose stdout and stderr are piped) to its exit code, each line it prints through `Console`, its
 * stderr as errors: so a build that runs inside `mk dev` prints as that command's own lines, not over its screen.
 */
export const exitCodeLogged = (command: ChildProcess.Command) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(command);
    const each = <E>(stream: Stream.Stream<Uint8Array, E>, print: (line: string) => Effect.Effect<void>) =>
      Stream.runForEach(Stream.splitLines(Stream.decodeText(stream)), (line) => (String.trim(line) === "" ? Effect.void : print(line))).pipe(Effect.ignore);
    yield* Effect.all([each(handle.stdout, (line) => Console.log(line)), each(handle.stderr, (line) => Console.error(line))], { concurrency: 2, discard: true });
    return yield* handle.exitCode;
  }));

/** Builds a runtime with Gradle in the checkout (`apps/runtimes/<project>`) and returns its jar. */
export const buildRuntime = Effect.fn("buildRuntime")(function* (root: string, runtime: Runtime, args: ReadonlyArray<string> = []) {
  const path = yield* Path.Path;
  const project = path.join(root, "apps/runtimes", runtimes[runtime].project);
  const { jar, task } = runtimes[runtime];
  // A failed build fails its step, so its line is marked failed, not done.
  yield* exitCodeLogged(ChildProcess.make(path.join(project, "gradlew"), ["-q", "--console=plain", task, ...args], { cwd: project, stdin: "ignore" })).pipe(
    Effect.flatMap((built) => (built === 0 ? Effect.void : Effect.fail(DownloadFailed.make({ what: jar, reason: `the ${runtime} build failed` })))),
    step({ title: `Build ${jar}` }),
  );
  return path.join(project, "build/libs", jar);
});

/** A runtime's jar matching this CLI: built in a checkout, downloaded for a release. */
export const runtimeJar = Effect.fn("runtimeJar")(function* (runtime: Runtime) {
  const current = yield* installation;
  if (current._tag === "Checkout") return yield* buildRuntime(current.root, runtime);
  // A release carries the type generator in its own package, next to cli.js: no download before mk init's types.
  if (runtime === "typegen") return (yield* Path.Path).join(import.meta.dirname, runtimes.typegen.jar);
  return yield* releaseFile(current.manifest, runtimes[runtime].jar);
});

/** Where an unpacked GraalVM keeps `java`. */
const javaIn = (root: string) =>
  String.startsWith(platform, "macos") ? `${root}/Contents/Home/bin/java` : String.startsWith(platform, "windows") ? `${root}/bin/java.exe` : `${root}/bin/java`;

/**
 * The Java the servers and clients run on: `--java` if given; in a checkout `java` from the PATH (the repo
 * pins GraalVM with mise); for a release the pinned Oracle GraalVM, downloaded once into the cache.
 */
export const javaExecutable = Effect.fn("javaExecutable")(function* (flag: Option.Option<string>) {
  if (Option.isSome(flag)) return flag.value;
  const current = yield* installation;
  if (current._tag === "Checkout") return "java";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { graalvm: version } = current.manifest.versions;
  const what = `GraalVM ${version}`;
  const minekubeHome = yield* home;
  const cache = path.join(minekubeHome, "cache");
  const root = path.join(cache, `graalvm-jdk-${version}`);
  const java = javaIn(root);
  if (yield* fs.exists(java)) return java;
  const download = current.manifest.graalvm[platform];
  if (download === undefined) {
    return yield* DownloadFailed.make({ what, reason: `Oracle builds none for ${platform}; pass --java with a Java 25 executable` });
  }
  yield* step({ title: "Java runtime", detail: () => `${what}, first time only` })(installArchive({
    what,
    url: download.url,
    checksum: { sha256: download.sha256 },
    size: download.size,
    target: root,
    ready: path.relative(root, java),
    // The JDK's one top directory, `graalvm-jdk-<version>+<build>`.
    inside: (unpacked) =>
      Effect.flatMap(Effect.orDie(fs.readDirectory(unpacked)), (entries) =>
        entries.length === 1 && entries[0] !== undefined
          ? Effect.succeed(path.join(unpacked, entries[0]))
          : DownloadFailed.make({ what, reason: `${download.url} holds ${entries.length} entries at its top, not one directory` })),
  }));
  return java;
});
