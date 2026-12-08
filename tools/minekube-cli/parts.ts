/**
 * A project's parts: a game for Paper in src/, a proxy bundle for Velocity in proxy/. `mk init` writes a project
 * without any and adds the parts it is asked for; `mk add` adds one later. One writer for both, which never
 * overwrites a file.
 */
import { Array, Console, Effect, FileSystem, Option, Order, Path, Record, Result, Schema, Stream, String } from "effect";
import { CliError } from "effect/cli";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PlatformVersion } from "@minekube/network/Registry";
import { addToConfig, bundlesIn } from "./config-edit.ts";
import { sdkPackages } from "./installation.ts";
import { hostedPaper, newestStable, type PlatformUnavailable } from "./platforms.ts";
import { freeName } from "./scaffold.ts";
import { step } from "./steps.ts";

export type Part = "game" | "proxy";

export const allParts: ReadonlyArray<Part> = ["game", "proxy"];

/** What each part is, as a person reads it. */
export const partNames: { readonly [P in Part]: string } = { game: "a game for Paper", proxy: "proxy code for Velocity" };

/** The platform each part's bundle runs on. */
export const partPlatform: { readonly [P in Part]: "paper" | "velocity" } = { game: "paper", proxy: "velocity" };

/** The template's files of each part. */
export const partFiles: { readonly [P in Part]: ReadonlyArray<string> } = {
  game: ["src/tsconfig.json", "src/Round.ts", "src/Round.test.ts", "src/game.ts", "src/sleep.ts", "types/paper/package.json"],
  proxy: ["proxy/tsconfig.json", "proxy/Lobby.ts", "proxy/Lobby.test.ts", "proxy/velocity.ts", "types/velocity/package.json"],
};

/** Each part's module that its bundle exports. */
const entries: { readonly [P in Part]: string } = { game: "src/game.ts", proxy: "proxy/velocity.ts" };

/**
 * The platform types of each part, `file:./types/<platform>`: no package ships them. `mk` generates them for the
 * version the project names (`mk types`).
 */
const partTypes: { readonly [P in Part]: string } = { game: "@minekube/paper-types", proxy: "@minekube/velocity-types" };

/** The packages only a part needs: its SDK and its types. */
export const partPackages = (part: Part): ReadonlyArray<string> => [
  ...Array.map(Array.filter(sdkPackages, (sdk) => sdk.part === part), (sdk) => sdk.name),
  partTypes[part],
];

/** The parts a project of bundles on `platforms` lacks: a game runs on Paper or Minestom, a proxy bundle on Velocity. */
export const missingParts = (platforms: ReadonlyArray<string>): ReadonlyArray<Part> =>
  Array.filter(allParts, (part) => !Array.some(platforms, (platform) => (part === "game" ? platform === "paper" || platform === "minestom" : platform === "velocity")));

/**
 * A new game's server in its network (`instances.main`): it sleeps while empty (`src/sleep.ts`) and wakes for the next
 * player. No bigger than the free grant of Minekube's Cloud Games (1536 MiB of memory, 2048 MiB of volumes), so a new
 * game deploys to a free network.
 */
export const mainInstance = {
  name: "main",
  labels: { "minekube.com/entry": "true" },
  resources: { memoryMiB: 1536 },
  volumes: { "/data": { name: "main", sizeMiB: 2048 } },
} as const;

/** `mainInstance` as the lines vite.config.ts gets. */
const mainInstanceLines = {
  name: mainInstance.name,
  lines: [
    "main: {",
    "  platform: \"paper\",",
    "  labels: { \"minekube.com/entry\": \"true\" },",
    `  resources: { memoryMiB: ${mainInstance.resources.memoryMiB} },`,
    `  volumes: { "/data": { name: "${mainInstance.volumes["/data"].name}", sizeMiB: ${mainInstance.volumes["/data"].sizeMiB} } },`,
    "},",
  ],
};

/** A bundle name from the project's directory: lowercase letters, digits and -, so it names a network too. */
export const bundleName = (directory: string) => {
  const name = String.replace(String.replaceAll(String.toLowerCase(directory), /[^a-z0-9-]+/g, "-"), /^-+|-+$/g, "");
  return name === "" ? "game" : String.slice(name, 0, 48);
};

/** The versions a host runs, where the project's version is also that of its fixed instance. */
const hosted: { readonly [P in Part]: ReadonlyArray<string> | undefined } = { game: hostedPaper, proxy: undefined };

/** The platform version a new part is built for: the one given, checked, else the newest stable one a host runs. */
export const partVersion = Effect.fn("partVersion")(function* (part: Part, given: Option.Option<string>) {
  const platform = partPlatform[part];
  const among = hosted[part];
  const checked: Effect.Effect<string, PlatformUnavailable | CliError.UserError, HttpClient.HttpClient> = Option.match(given, {
    onNone: () => newestStable(platform, among),
    onSome: (text) => Schema.decodeEffect(PlatformVersion)(text).pipe(
      Effect.mapError(() => CliError.UserError.make({ cause: `${text} is no ${platform} version: write it as PaperMC does, such as ${platform === "paper" ? "1.21.8" : "4.3.1"}` })),
      Effect.tap((chosen) =>
        among === undefined || among.includes(chosen)
          ? Effect.void
          : Console.error(`Warning: a host runs no Paper ${chosen}, so it refuses the fixed instance main (Unsupported). Hosts run ${Array.join(among, ", ")}.`)
      ),
    ),
  });
  return yield* checked;
});

/** The project's package.json as it is, its keys in their order, written back as Bun writes it. */
export const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 });
const Dependencies = Schema.Record(Schema.String, Schema.String);

/**
 * Where the project gets the SDK package in `tarball` from: the Minekube distribution or `vendor/` it got
 * `@minekube/vite` from, so its SDK packages stay those it was created with.
 */
const sdkSpecifier = Effect.fn("sdkSpecifier")(function* (directory: string, vite: Option.Option<string>, tarball: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vendor = "file:./vendor/";
  if (Option.exists(vite, String.startsWith(vendor))) {
    const files = yield* fs.readDirectory(path.join(directory, "vendor")).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const packed = new RegExp(`^${String.replace(tarball, /\.tgz$/, "")}(-[0-9a-f]{12})?\\.tgz$`);
    const found = Array.findFirst(Array.sort(files, Order.String), (file) => packed.test(file));
    if (Option.isSome(found)) return `${vendor}${found.value}`;
  }
  const fromDistribution = Option.filter(vite, String.endsWith("/minekube-vite.tgz"));
  if (Option.isSome(fromDistribution)) return `${String.slice(fromDistribution.value, 0, -"minekube-vite.tgz".length)}${tarball}`;
  return yield* CliError.UserError.make({
    cause: `package.json names @minekube/vite as ${Option.getOrElse(vite, () => "nothing")}, so mk can't tell which Minekube SDK the project uses. Add ${tarball} from that place yourself.`,
  });
});

/** What adding a part did: its bundle, its files, and the lines for vite.config.ts that mk could not place itself. */
export interface Added {
  readonly bundle: string;
  readonly files: ReadonlyArray<string>;
  readonly version: string;
  readonly linesToAdd: Option.Option<ReadonlyArray<string>>;
}

/**
 * Adds `part` to the project in `directory`, named after `name`: its files from the template, its bundle, platform
 * version and fixed instance in vite.config.ts, its SDK and types in package.json. Refuses when a file of it exists.
 * The types themselves and `bun install` are the caller's.
 */
export const writePart = Effect.fn("writePart")(function* (given: { readonly directory: string; readonly name: string; readonly part: Part; readonly version: string }) {
  const { directory, part } = given;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
  const files = partFiles[part];
  const existing = yield* Effect.filter(files, (file) => fs.exists(path.join(directory, file)), { concurrency: 1 });
  if (existing.length > 0) {
    return yield* CliError.UserError.make({ cause: `${Array.join(existing, ", ")} ${existing.length === 1 ? "exists" : "exist"} already, and mk add overwrites no file. Move ${existing.length === 1 ? "it" : "them"} away first.` });
  }
  const configFile = path.join(directory, "vite.config.ts");
  const source = yield* fs.readFileString(configFile);
  const taken = bundlesIn(source);
  // Named after the project's first bundle, as mk init names both parts, else after its folder.
  const name = Option.getOrElse(Option.map(Array.head(taken), (first) => String.replace(first, /-proxy$/, "")), () => given.name);
  const bundle = freeName({ base: part === "game" ? name : `${name}-proxy`, taken: (candidate) => taken.includes(candidate) });
  const manifestFile = path.join(directory, "package.json");
  const manifest = yield* fs.readFileString(manifestFile).pipe(Effect.flatMap(Schema.decodeEffect(PackageJson)));
  const dependencies = yield* Schema.decodeUnknownEffect(Dependencies)(manifest["dependencies"] ?? {});
  const devDependencies = yield* Schema.decodeUnknownEffect(Dependencies)(manifest["devDependencies"] ?? {});
  const added: Record<string, string> = { [partTypes[part]]: `file:./types/${partPlatform[part]}` };
  for (const sdk of Array.filter(sdkPackages, (candidate) => candidate.part === part)) {
    added[sdk.name] = yield* sdkSpecifier(directory, Option.fromUndefinedOr(devDependencies["@minekube/vite"]), sdk.tarball);
  }
  for (const file of files) {
    yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true });
    yield* fs.copyFile(path.join(template, file), path.join(directory, file));
  }
  const edited = addToConfig({
    source,
    addition: {
      bundle,
      platform: partPlatform[part],
      entry: entries[part],
      version: given.version,
      instance: part === "game" ? Option.some(mainInstanceLines) : Option.none(),
    },
  });
  if (Result.isSuccess(edited)) yield* fs.writeFileString(configFile, edited.success);
  const sorted = Record.fromEntries(Array.sort(Record.toEntries({ ...dependencies, ...added }), Order.mapInput(Order.String, ([name]: readonly [string, string]) => name)));
  yield* fs.writeFileString(manifestFile, `${yield* Schema.encodeEffect(PackageJson)({ ...manifest, dependencies: sorted })}\n`);
  return { bundle, files, version: given.version, linesToAdd: Result.getFailure(edited) } satisfies Added;
});

class InstallFailed extends Schema.TaggedError<InstallFailed, { readonly brand: unique symbol }>()("InstallFailed", { exitCode: Schema.Int, output: Schema.String }) {
  override get message() {
    return `bun install exited with code ${this.exitCode}${this.output === "" ? "" : `:\n${String.trimEnd(this.output)}`}`;
  }
}

/** `bun install` in `directory`, as a step: what it says only when it fails. */
export const installDependencies = Effect.fn("installDependencies")(function* (directory: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const [exitCode, output] = yield* Effect.scoped(Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, ["install"], { cwd: directory, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
    return yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 2 });
  })).pipe(step({ title: "Install dependencies" }));
  if (exitCode !== 0) return yield* InstallFailed.make({ exitCode, output });
});
