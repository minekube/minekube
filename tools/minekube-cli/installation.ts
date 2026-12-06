import { type DevAddresses, devAddresses } from "@minekube/vite/DevSlot";
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Schema, Stream, String } from "effect";
import { CliError } from "effect/cli";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { gradleProperties } from "./properties.ts";

/**
 * Where this CLI runs from and what it fetches. From a Minekube checkout it builds the runtimes with Gradle,
 * reads the pinned versions from the repo and keeps its state in the repo's `.dev`. A release (the package
 * `bun run dist` builds) carries `manifest.json` next to its code instead: the versions it runs, and the
 * files of its distribution with their SHA-256, which it downloads from MINEKUBE_DIST into `~/.minekube`.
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

export const Manifest = Schema.Struct({
  /** The build, `<commit>` or `<commit>-dirty`: the folder of its files in the distribution. */
  build: Schema.String,
  version: Schema.String,
  /** The distribution this build was made for; MINEKUBE_DIST overrides it. */
  dist: Schema.optional(Schema.String),
  versions: Versions,
  /** GraalVM by platform (`macos-aarch64`, `linux-x86_64`, …), with the vendor's SHA-256. */
  graalvm: Schema.Record(Schema.String, Download),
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

export class NeedsCheckout extends Schema.TaggedError<NeedsCheckout, { readonly brand: unique symbol }>()("NeedsCheckout", { what: Schema.String, build: Schema.String }) {
  override get message() {
    return `${this.what} runs from a Minekube checkout only, not from a release of the CLI (build ${this.build}).`;
  }
}

/** The checkout this CLI runs from, for what only a checkout has (`what`: the relay, the API). */
export const checkout = (what: string) =>
  Effect.flatMap(installation, (current) =>
    current._tag === "Checkout" ? Effect.succeed(current.root) : Effect.fail(NeedsCheckout.make({ what, build: current.manifest.build })));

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
  const paper = yield* gradleProperties("paper-runtime", ["paperVersion", "paperBuild"]);
  const velocity = yield* gradleProperties("velocity-runtime", ["velocityVersion", "velocityBuild"]);
  const minestom = yield* gradleProperties("minestom-runtime", ["minestomVersion"]);
  const client = yield* gradleProperties("fabric-runtime", ["minecraftVersion", "fabricLoaderVersion"]);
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
/** The time since `since`, in seconds. */
const secondsSince = (since: number) => Effect.map(Clock.currentTimeMillis, (now) => `${((now - since) / 1000).toFixed(1)} s`);

/**
 * Downloads `url` to `file` unless it is there, streamed to disk and checked against `sha256` before it gets
 * its name, so a file that exists is complete and verified.
 */
export const fetchVerified = Effect.fn("fetchVerified")(function* (what: string, url: string, file: string, sha256: string, size: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (yield* fs.exists(file)) return file;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
  const started = yield* Clock.currentTimeMillis;
  yield* Console.log(`Downloading ${what} (${megabytes(size)})`);
  const hasher = new Bun.CryptoHasher("sha256");
  // Written beside its final place, in a directory of its own that goes when the download ends, however it ends.
  yield* Effect.gen(function* () {
    const partial = yield* fs.makeTempFileScoped({ directory: path.dirname(file), prefix: ".download-" });
    yield* client.get(url).pipe(
      Effect.flatMap((response) => response.stream.pipe(Stream.tap((chunk) => Effect.sync(() => hasher.update(chunk))), Stream.run(fs.sink(partial)))),
      Effect.mapError((cause) => DownloadFailed.make({ what, reason: `${url}: ${globalThis.String(cause)}` })),
    );
    const actual = hasher.digest("hex");
    if (actual !== sha256) return yield* DownloadFailed.make({ what, reason: `${url} has SHA-256 ${actual}, expected ${sha256}` });
    yield* fs.rename(partial, file);
  }).pipe(Effect.scoped);
  const took = yield* secondsSince(started);
  yield* Console.log(`Downloaded ${what} in ${took}`);
  return file;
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
  const base = yield* distribution(manifest);
  return yield* fetchVerified(name, `${base}/${name}`, path.join(root, "cache", manifest.build, name), entry.sha256, entry.size);
});

/**
 * The SDK packages a new project gets, with the part that needs them: from a checkout packed as `bun publish`
 * would ship them, from a release its distribution's tarballs (`bun run dist` packs the same). The template
 * names each `file:./vendor/<tarball>`; from a checkout the project gets it named by its content hash, so Bun
 * resolves new SDK contents instead of reusing a cached tarball the lockfile pins by integrity.
 */
export const sdkPackages: ReadonlyArray<{ readonly name: string; readonly directory: string; readonly tarball: string; readonly part?: "game" | "proxy" }> = [
  { name: "@minekube/runtime", directory: "packages/runtime", tarball: "minekube-runtime.tgz" },
  { name: "@minekube/paper", directory: "packages/paper", tarball: "minekube-paper.tgz", part: "game" },
  { name: "@minekube/minestom", directory: "packages/minestom", tarball: "minekube-minestom.tgz" },
  { name: "@minekube/velocity", directory: "packages/velocity", tarball: "minekube-velocity.tgz", part: "proxy" },
  { name: "@minekube/network", directory: "packages/network", tarball: "minekube-network.tgz" },
  { name: "@minekube/vite", directory: "packages/vite", tarball: "minekube-vite.tgz" },
];

/**
 * The Minekube jars: the runtimes, and the type generator `mk` runs without a server (`mk types`). Each is built by
 * a Gradle project in a checkout (`apps/<project>`), and is a file of the distribution in a release.
 */
export const runtimes = {
  "paper-runtime": { project: "paper-runtime", jar: "minekube-paper-runtime.jar", task: "jar" },
  "velocity-runtime": { project: "velocity-runtime", jar: "minekube-velocity-runtime.jar", task: "jar" },
  "minestom-runtime": { project: "minestom-runtime", jar: "minekube-minestom-runtime.jar", task: "jar" },
  "fabric-runtime": { project: "fabric-runtime", jar: "minekube-fabric-runtime.jar", task: "build" },
  typegen: { project: "paper-runtime", jar: "minekube-typegen.jar", task: "typegenJar" },
} as const;
export type Runtime = keyof typeof runtimes;

/** Builds a runtime with Gradle in the checkout (`apps/<project>`) and returns its jar. */
export const buildRuntime = Effect.fn("buildRuntime")(function* (root: string, runtime: Runtime, args: ReadonlyArray<string> = []) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const project = path.join(root, "apps", runtimes[runtime].project);
  const { jar, task } = runtimes[runtime];
  yield* Console.log(`Building ${jar}`);
  const built = yield* spawner.exitCode(ChildProcess.make(path.join(project, "gradlew"), ["-q", task, ...args], {
    cwd: project, stdin: "ignore", stdout: "inherit", stderr: "inherit",
  }));
  if (built !== 0) return yield* DownloadFailed.make({ what: jar, reason: `the ${runtime} build failed` });
  return path.join(project, "build/libs", jar);
});

/** A runtime's jar matching this CLI: built in a checkout, downloaded for a release. */
export const runtimeJar = Effect.fn("runtimeJar")(function* (runtime: Runtime) {
  const current = yield* installation;
  return current._tag === "Checkout" ? yield* buildRuntime(current.root, runtime) : yield* releaseFile(current.manifest, runtimes[runtime].jar);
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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
  const archive = yield* fetchVerified(what, download.url, path.join(cache, path.basename(new URL(download.url).pathname)), download.sha256, download.size);
  // Unpacked beside its final place, then moved there, so a GraalVM in the cache is always whole.
  const started = yield* Clock.currentTimeMillis;
  const unpacked = yield* fs.makeTempDirectory({ directory: cache, prefix: ".graalvm-" });
  const code = yield* spawner.exitCode(ChildProcess.make("tar", ["-xf", archive, "-C", unpacked], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
  if (code !== 0) return yield* DownloadFailed.make({ what, reason: `tar could not unpack ${archive}` });
  const [top] = yield* fs.readDirectory(unpacked);
  if (top === undefined) return yield* DownloadFailed.make({ what, reason: `${archive} is empty` });
  yield* fs.rename(path.join(unpacked, top), root);
  yield* fs.remove(unpacked, { recursive: true });
  yield* fs.remove(archive);
  const took = yield* secondsSince(started);
  yield* Console.log(`Unpacked ${what} into ${root} in ${took}`);
  return java;
});
