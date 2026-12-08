#!/usr/bin/env bun
/**
 * Builds the Minekube distribution from this checkout into `<out>/<build>/`: the CLI (`mk`, its code bundled
 * into one file next to its template, with Effect's and OpenTUI's packages as its only npm dependencies), the SDK packages a project depends on, the runtime jars,
 * the local API's bundle (`minekube-api.json`), the relay for each platform, `manifest.json` with the versions and
 * SHA-256 of everything the CLI downloads, and `SHA256SUMS` of every file. The CLI carries the same manifest, so a CLI and
 * the runtimes it downloads always come from one build. `bun run dist`; CI runs it on every push to `main`.
 * Hosting `<out>` at a public URL (MINEKUBE_DIST) is separate.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Console, Effect, FileSystem, Layer, Option, Path, Record, Schema, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ApiBundleJson, buildApiBundle, workerdDownloads } from "./api-bundle.ts";
import { buildRuntime, checkoutVersions, Manifest, platform, runtimes, sdkPackages } from "./installation.ts";
import { buildRelay, relayFile } from "./relay.ts";
import { apiUrl } from "./apis.ts";
import { stampApi } from "./stamp.ts";

class ReleaseFailed extends Schema.TaggedError<ReleaseFailed, { readonly brand: unique symbol }>()("ReleaseFailed", { message: Schema.String }) {}

/** Oracle's names for the platforms it builds GraalVM for; it has no build for macOS on x86-64. */
const graalvmPlatforms: { readonly [platform: string]: string } = {
  "linux-x86_64": "linux-x64_bin.tar.gz",
  "linux-aarch64": "linux-aarch64_bin.tar.gz",
  "macos-aarch64": "macos-aarch64_bin.tar.gz",
  "windows-x86_64": "windows-x64_bin.zip",
};

/** GraalVM's archive for each platform, with the SHA-256 Oracle's download server keeps for it. */
const graalvmDownloads = Effect.fn("graalvmDownloads")(function* (version: string) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const downloads: { [platform: string]: { url: string; sha256: string; size: number } } = {};
  for (const [platform, suffix] of Record.toEntries(graalvmPlatforms)) {
    const url = `https://gds.oracle.com/download/graal/${String.split(version, ".")[0]}/archive/graalvm-jdk-${version}_${suffix}`;
    const response = yield* client.execute(HttpClientRequest.head(url));
    const sha256 = response.headers["opc-meta-content-sha256"];
    const size = Number(response.headers["content-length"]);
    if (sha256 === undefined || !Number.isFinite(size)) return yield* ReleaseFailed.make({ message: `Oracle names no SHA-256 or size for ${url}` });
    downloads[platform] = { url, sha256, size };
  }
  return downloads;
});

/**
 * What the CLI bundle leaves to npm: Effect's packages, and OpenTUI's, whose native library comes as one package per
 * platform that npm picks.
 */
const external = ["effect", "@effect/*", "@opentui/*"] as const;

const PackageJson = Schema.fromJsonString(Schema.Struct({
  version: Schema.String,
  engines: Schema.Struct({ bun: Schema.String }),
  dependencies: Schema.Record(Schema.String, Schema.String),
}));
/** The manifest as the distribution and the CLI carry it. */
const ManifestJson = Schema.fromJsonString(Manifest, { space: 2 });
/** The CLI package's package.json, written as it is given. */
const PackageJsonOut = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const RootPackageJson = Schema.fromJsonString(Schema.Struct({ workspaces: Schema.Struct({ catalog: Schema.Record(Schema.String, Schema.String) }) }));

const output = (command: ChildProcess.Command) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) => spawner.string(command)).pipe(Effect.map(String.trim));

const release = Command.make("release", {
  out: Argument.String("directory").pipe(Argument.withDescription("Where to write the distribution: <directory>/<build>/.")),
  natives: Flag.String("natives").pipe(Flag.optional, Flag.withDescription(
    "The connector's native libraries for every platform, as <dir>/<os>-<arch>/ (the natives CI job). Without it the jars carry this machine's only.",
  )),
  relays: Flag.String("relays").pipe(Flag.optional, Flag.withDescription(
    "The relay for every platform, as <dir>/<os>-<arch>/minekube-relay (.exe on Windows; the natives CI job). Without it the distribution carries this machine's only.",
  )),
  dist: Flag.String("dist").pipe(Flag.optional, Flag.withDescription("The URL the distribution will be served from, the CLI's default for MINEKUBE_DIST.")),
  api: Flag.String("api").pipe(Flag.optional, Flag.withMetavar("url"), Flag.withDescription(
    "The Minekube API the CLI talks to by default. Without it, the local one (mk api), as in a checkout.",
  )),
  namedApis: Flag.String("named-api").pipe(Flag.atLeast(0), Flag.withMetavar("name=url"), Flag.withDescription(
    "An API --api and MINEKUBE_API take by name, such as staging=https://api.staging.example.com.",
  )),
}, ({ out, natives, relays, dist, api: defaultApi, namedApis }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = path.resolve(import.meta.dirname, "../..");
    const build = yield* output(ChildProcess.make("git", ["describe", "--always", "--dirty", "--abbrev=12", "--exclude=*"], { cwd: root }));
    // The commit's time orders releases (`mk upgrade`'s notice): a build is a commit id, which orders nothing.
    const committedAt = yield* output(ChildProcess.make("git", ["show", "-s", "--format=%ct", "HEAD"], { cwd: root }));
    const directory = path.join(path.resolve(out), build);
    yield* fs.remove(directory, { recursive: true, force: true });
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* Console.log(`Building the Minekube distribution ${build} into ${directory}`);
    const files: { [name: string]: { sha256: string; size: number } } = {};
    const add = Effect.fn("add")(function* (name: string) {
      const bytes = yield* fs.readFile(path.join(directory, name));
      files[name] = { sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), size: bytes.length };
    });

    const nativesArgs = Option.match(natives, { onNone: () => [], onSome: (dir) => [`-PconnectorNatives=${path.resolve(dir)}`] });
    for (const runtime of Record.keys(runtimes)) {
      // The type generator goes into the CLI's package, below: mk init needs it before any download.
      if (runtime === "typegen") continue;
      // The connector's natives go into the server runtimes only.
      const jar = yield* buildRuntime(root, runtime, runtimes[runtime].project === "fabric-runtime" ? [] : nativesArgs);
      yield* fs.copyFile(jar, path.join(directory, runtimes[runtime].jar));
      yield* add(runtimes[runtime].jar);
    }
    const typegen = yield* buildRuntime(root, "typegen");
    // The API this build is made for, kept as mk keeps an API's URL: the CLI's default (the manifest's api) and the
    // Vite plugin's (minekube.api in @minekube/vite), one value for both.
    const builtFor = yield* Option.match(defaultApi, {
      onNone: () => Effect.succeed(Option.none<string>()),
      onSome: (text) => Option.match(apiUrl(text), {
        onNone: () => Effect.fail(ReleaseFailed.make({ message: `--api ${text}: give an http(s) URL` })),
        onSome: Effect.succeedSome,
      }),
    });
    for (const sdk of sdkPackages) {
      const exitCode = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", path.join(directory, sdk.tarball)], {
        cwd: path.join(root, sdk.directory), stdin: "ignore", stdout: "ignore", stderr: "inherit",
      }));
      if (exitCode !== 0) return yield* ReleaseFailed.make({ message: `Packing ${sdk.name} failed` });
      if (sdk.name === "@minekube/vite" && Option.isSome(builtFor)) yield* stampApi({ tarball: path.join(directory, sdk.tarball), api: builtFor.value });
      yield* add(sdk.tarball);
    }

    // The local API: its bundle, and workerd from npm for every platform, the release it was built with.
    const api = yield* buildApiBundle(root);
    const apiJson = yield* Schema.encodeEffect(ApiBundleJson)(api);
    yield* fs.writeFileString(path.join(directory, "minekube-api.json"), apiJson);
    yield* add("minekube-api.json");
    const workerd = yield* workerdDownloads(api.workerd);
    // The relay `mk dev`, `mk relay` and the dev network run: every platform's from CI, else this machine's.
    const relayBinaries = yield* Option.match(relays, {
      onNone: () => Effect.map(buildRelay(root), (binary) => [[platform, binary] as const]),
      onSome: (dir) =>
        Effect.map(fs.readDirectory(path.resolve(dir)), (platforms) =>
          Array.map(platforms, (of) => [of, path.join(path.resolve(dir), of, String.startsWith(of, "windows") ? "minekube-relay.exe" : "minekube-relay")] as const)),
    });
    for (const [of, binary] of relayBinaries) {
      yield* fs.copyFile(binary, path.join(directory, relayFile(of)));
      yield* add(relayFile(of));
    }

    const versions = yield* checkoutVersions(root);
    const { version, engines, dependencies } = yield* fs.readFileString(path.join(import.meta.dirname, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)),
    );
    const { workspaces } = yield* fs.readFileString(path.join(root, "package.json")).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RootPackageJson)));
    // Effect's packages stay npm dependencies: one copy of `effect` for all of them, and the devtools read their
    // page from their own package. OpenTUI's too: its native library is a package per platform. Everything else, the
    // Minekube packages too, is bundled.
    const effectPackages = Array.filter(Record.toEntries(dependencies), ([name]) => Array.some(external, (pattern) => new Bun.Glob(pattern).match(name)));
    const npm = Record.fromEntries(Array.map(effectPackages, ([name, specifier]) => [name, specifier === "catalog:" ? workspaces.catalog[name] : specifier] as const));
    const graalvm = yield* graalvmDownloads(versions.graalvm);
    // Kept as mk keeps an API's URL, so a session made with one is found with the other.
    const apis = yield* Effect.forEach(namedApis, (pair) => {
      const at = String.indexOf("=")(pair);
      const name = Option.map(at, (index) => String.slice(pair, 0, index));
      const url = Option.flatMap(at, (index) => apiUrl(String.slice(pair, index + 1)));
      return Option.isNone(name) || name.value === "" || name.value === "local" || Option.isNone(url)
        ? Effect.fail(ReleaseFailed.make({ message: `--named-api ${pair}: write it as name=url, with an http(s) URL and a name other than local` }))
        : Effect.succeed([String.toLowerCase(name.value), url.value] as const);
    }, { concurrency: 1 });
    const encodedManifest = yield* Schema.encodeEffect(ManifestJson)({
      build,
      builtAt: Number.parseInt(committedAt, 10) * 1000,
      version,
      bun: String.replace(/^>=\s*/, "")(engines.bun),
      ...Option.match(dist, { onNone: () => ({}), onSome: (url) => ({ dist: url }) }),
      ...Option.match(builtFor, { onNone: () => ({}), onSome: (url) => ({ api: url }) }),
      ...(apis.length === 0 ? {} : { apis: Record.fromEntries(apis) }),
      versions,
      graalvm,
      workerd,
      files,
    });
    const manifestJson = `${encodedManifest}\n`;

    // The CLI: one bundled file, its template and the manifest, packed as `bun add -g` installs it.
    const stage = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-cli-" });
    // Split, so what `mk` loads only on demand (the full-screen view of `mk dev`, and OpenTUI with it) is a chunk of its
    // own that no other command loads.
    const bundled = yield* Effect.promise(() => Bun.build({ entrypoints: [path.join(import.meta.dirname, "cli.ts")], target: "bun", external: [...external], splitting: true, throw: false }));
    if (!bundled.success || !Array.some(bundled.outputs, (output) => output.kind === "entry-point")) {
      return yield* ReleaseFailed.make({ message: Array.join(Array.map(bundled.logs, globalThis.String), "\n") });
    }
    yield* Effect.forEach(bundled.outputs, (output) =>
      Effect.flatMap(Effect.promise(() => output.text()), (text) =>
        fs.writeFileString(path.join(stage, output.path), text, output.kind === "entry-point" ? { mode: 0o755 } : {})), { concurrency: 1, discard: true });
    yield* fs.copy(path.join(import.meta.dirname, "template"), path.join(stage, "template"));
    yield* fs.remove(path.join(stage, "template/node_modules"), { recursive: true, force: true });
    // Projects lint as this checkout does (`mk init` copies it).
    yield* fs.copyFile(path.join(root, ".oxlintrc.json"), path.join(stage, "template/.oxlintrc.json"));
    yield* fs.writeFileString(path.join(stage, "manifest.json"), manifestJson);
    yield* fs.copyFile(typegen, path.join(stage, runtimes.typegen.jar));
    const packageJson = yield* Schema.encodeEffect(PackageJsonOut)({
      name: "@minekube/cli",
      version,
      description: "The Minekube CLI: create Minecraft games and networks in Effect TypeScript and develop them on a local server with hot reload.",
      license: "MIT",
      type: "module",
      bin: { minekube: "cli.js", mk: "cli.js" },
      // The oldest Bun that runs it, as the installers check it.
      engines,
      dependencies: npm,
    });
    yield* fs.writeFileString(path.join(stage, "package.json"), `${packageJson}\n`);
    yield* fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
    yield* fs.copyFile(path.join(import.meta.dirname, "THIRD_PARTY_NOTICES.md"), path.join(stage, "THIRD_PARTY_NOTICES.md"));
    const packed = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", path.join(directory, "minekube-cli.tgz")], {
      cwd: stage, stdin: "ignore", stdout: "ignore", stderr: "inherit",
    }));
    if (packed !== 0) return yield* ReleaseFailed.make({ message: "Packing the CLI failed" });
    yield* fs.writeFileString(path.join(directory, "manifest.json"), manifestJson);
    // Every file's SHA-256 as `sha256sum -c` reads it, for whoever downloads them without the CLI.
    const names = Array.sort([...Record.keys(files), "minekube-cli.tgz", "manifest.json"], String.Order);
    const sums = yield* Effect.forEach(names, (name) =>
      Effect.map(fs.readFile(path.join(directory, name)), (bytes) => `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}  ${name}\n`), { concurrency: 1 });
    yield* fs.writeFileString(path.join(directory, "SHA256SUMS"), Array.join(sums, ""));

    for (const name of [...Record.keys(files), "minekube-cli.tgz"]) {
      const { size } = yield* fs.stat(path.join(directory, name));
      yield* Console.log(`  ${String.padEnd(name, 32)} ${String.padStart((Number(size) / 1024 / 1024).toFixed(1), 6)} MB`);
    }
    yield* Console.log(`Install: bun add -g <MINEKUBE_DIST>/${build}/minekube-cli.tgz`);
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Build the Minekube distribution (CLI, SDK packages, runtime jars, the local API, relays, manifest) from this checkout."));

Command.run(release, { version: "0.1.0" }).pipe(
  Effect.provide(Layer.merge(FetchHttpClient.layer, BunServices.layer)),
  BunRuntime.runMain,
);
