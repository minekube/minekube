/**
 * A project's parts: a game for Paper in src/, a proxy bundle for Velocity in proxy/. `mk init` writes a project
 * without any and adds the parts it is asked for; `mk add` adds one later. One writer for both, which never
 * overwrites a file: the part's module, and its resources in the stack, `alchemy.run.ts`.
 */
import { Array, Console, Effect, FileSystem, Option, Order, Path, Record, Result, Schema, Stream, String } from "effect";
import { CliError } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PlatformVersion } from "@minekube/network/Registry";
import { type PlatformRelease, versioned, type Versioned } from "@minekube/alchemy/PlatformRelease";
import { sdkPackages, versions } from "./installation.ts";
import { hostedPaper } from "./platforms.ts";
import { projectName } from "./scaffold.ts";
import { type Addition, addToStack } from "./stack-edit.ts";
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

/** The name of each part's bundle, as its module declares it (`Minekube.Paper.Bundle<Game>()("game", ...)`). */
export const partBundle: { readonly [P in Part]: string } = { game: "game", proxy: "proxy" };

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

/** The name of the stack and of the network it declares, from the project's directory: lowercase letters, digits and -. */
export const stackName = (directory: string) => {
  const name = projectName(directory);
  return name === "" ? "game" : name;
};

/** The SDK package of each platform: the project has a platform when it depends on it. */
export const platformPackages: { readonly [P in Versioned]: string } = { paper: "@minekube/paper", minestom: "@minekube/minestom", velocity: "@minekube/velocity" };

const ManifestDependencies = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

/** The platforms the project in `root` has: those whose SDK package its package.json depends on. */
export const platformsOf = Effect.fn("platformsOf")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifest = yield* fs.readFileString(path.join(root, "package.json")).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ManifestDependencies))));
  const names = Array.appendAll(Record.keys(manifest.dependencies ?? {}), Record.keys(manifest.devDependencies ?? {}));
  return Array.filter(versioned, (platform) => Array.contains(names, platformPackages[platform]));
});

/** The versions a host runs, which the project's version should be among. */
const hosted: { readonly [P in Part]: ReadonlyArray<string> | undefined } = { game: hostedPaper, proxy: undefined };

/**
 * The platform version a new part is built for: the one the Minekube release pins (its SDK package's), unless `given`,
 * checked, which the stack then writes (`Paper.spec({ version })`). `override` is that given one.
 */
export const partRelease = Effect.fn("partRelease")(function* (part: Part, given: Option.Option<string>) {
  const platform = partPlatform[part];
  const among = hosted[part];
  if (Option.isNone(given)) {
    const pinned = yield* versions;
    const pin = pinned[platform];
    return { override: Option.none<string>(), release: { version: pin.version, build: Number(pin.build) } satisfies PlatformRelease };
  }
  const chosen = yield* Schema.decodeEffect(PlatformVersion)(given.value).pipe(
    Effect.mapError(() => CliError.UserError.make({ cause: `${given.value} is no ${platform} version: write it as PaperMC does, such as ${platform === "paper" ? "1.21.8" : "4.3.1"}` })),
  );
  if (among !== undefined && !among.includes(chosen)) {
    yield* Console.error(`Warning: a host runs no Paper ${chosen}, so it refuses the stack's server (Unsupported). Hosts run ${Array.join(among, ", ")}.`);
  }
  return { override: Option.some(chosen), release: { version: chosen } satisfies PlatformRelease };
});

/** The project's package.json as it is, its keys in their order, written back as Bun writes it. */
export const PackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown), { space: 2 });
const Dependencies = Schema.Record(Schema.String, Schema.String);

/**
 * Where the project gets the SDK package in `tarball` from: the Minekube distribution or `vendor/` it got
 * `@minekube/oxlint` from, so its SDK packages stay those it was created with.
 */
const sdkSpecifier = Effect.fn("sdkSpecifier")(function* (directory: string, anchor: Option.Option<string>, tarball: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vendor = "file:./vendor/";
  if (Option.exists(anchor, String.startsWith(vendor))) {
    const files = yield* fs.readDirectory(path.join(directory, "vendor")).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const packed = new RegExp(`^${String.replace(tarball, /\.tgz$/, "")}(-[0-9a-f]{12})?\\.tgz$`);
    const found = Array.findFirst(Array.sort(files, Order.String), (file) => packed.test(file));
    if (Option.isSome(found)) return `${vendor}${found.value}`;
  }
  const fromDistribution = Option.filter(anchor, String.endsWith("/minekube-oxlint.tgz"));
  if (Option.isSome(fromDistribution)) return `${String.slice(fromDistribution.value, 0, -"minekube-oxlint.tgz".length)}${tarball}`;
  return yield* CliError.UserError.make({
    cause: `package.json names @minekube/oxlint as ${Option.getOrElse(anchor, () => "nothing")}, so mk can't tell which Minekube SDK the project uses. Add ${tarball} from that place yourself.`,
  });
});

/** What adding a part did: its bundle, its files, and the lines for alchemy.run.ts that mk could not place itself. */
export interface Added {
  readonly bundle: string;
  readonly files: ReadonlyArray<string>;
  readonly linesToAdd: Option.Option<ReadonlyArray<string>>;
}

/**
 * What a part adds to the stack: for a game its server, which sleeps while empty (src/sleep.ts) and wakes for the next
 * player, no bigger than the free grant of Minekube's Cloud Games (1536 MiB of memory), so a new game deploys to a free
 * network; for proxy code its deployment. The platform version is the Minekube release's (the SDK package's), unless
 * `override` names another, which the game's spec then writes.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a value from a part and its version: no subject to pipe.
export const additionOf = (part: Part, override: Option.Option<string>): Addition =>
  part === "game"
    ? {
      imports: ["import { Paper } from \"@minekube/paper\";", "import Game from \"./src/game.ts\";"],
      declares: ["Game", "Paper", "main"],
      lines: [
        "// The server the network's host runs, so the game needs none of your own: a player's login wakes it, and",
        "// src/sleep.ts stops it again once no player has been on it for 10 minutes. It runs the Paper this Minekube",
        "// release pins, which types/paper has the API of (mk types); `version` runs another one a host serves. Its world",
        "// and key are in the volume, which stays when the server is replaced and when it is deleted.",
        `const main = yield* Minekube.Instance("main", { network, spec: Paper.spec({ memoryMiB: 1024${Option.match(override, { onNone: () => "", onSome: (version) => `, version: "${version}"` })}, volumes: { "/data": { name: "data", sizeMiB: 2048 } } }) });`,
        "// Where players of the network arrive: its bare address leads to the server.",
        "yield* Minekube.Route(\"Entry\", { network: network.name, hostname: \"@\", to: main });",
        "yield* Minekube.Deployment(\"Game\", { bundles: [yield* Game], network, on: [main] });",
      ],
    }
    : {
      imports: ["import ProxyBundle from \"./proxy/velocity.ts\";"],
      declares: ["ProxyBundle"],
      lines: [
        "// The proxy code runs on the network's proxy, built for the Velocity this Minekube release pins (types/velocity",
        "// has its API: mk types).",
        "yield* Minekube.Deployment(\"Proxy\", { bundles: [yield* ProxyBundle], network, on: \"*\" });",
      ],
    };

/**
 * Adds `part` to the project in `directory`: its files from the template, its resources in alchemy.run.ts, its SDK and
 * types in package.json. Refuses when a file of it exists. The types themselves and `bun install` are the caller's.
 */
export const writePart = Effect.fn("writePart")(function* (given: { readonly directory: string; readonly part: Part; readonly override: Option.Option<string> }) {
  const { directory, part } = given;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const template = yield* path.fromFileUrl(new URL("./template", import.meta.url));
  const files = partFiles[part];
  const existing = yield* Effect.filter(files, (file) => fs.exists(path.join(directory, file)), { concurrency: 1 });
  if (existing.length > 0) {
    return yield* CliError.UserError.make({ cause: `${Array.join(existing, ", ")} ${existing.length === 1 ? "exists" : "exist"} already, and mk add overwrites no file. Move ${existing.length === 1 ? "it" : "them"} away first.` });
  }
  const stackFile = path.join(directory, "alchemy.run.ts");
  const source = yield* fs.readFileString(stackFile);
  const manifestFile = path.join(directory, "package.json");
  const manifest = yield* fs.readFileString(manifestFile).pipe(Effect.flatMap(Schema.decodeEffect(PackageJson)));
  const dependencies = yield* Schema.decodeUnknownEffect(Dependencies)(manifest["dependencies"] ?? {});
  const devDependencies = yield* Schema.decodeUnknownEffect(Dependencies)(manifest["devDependencies"] ?? {});
  const added: Record<string, string> = { [partTypes[part]]: `file:./types/${partPlatform[part]}` };
  for (const sdk of Array.filter(sdkPackages, (candidate) => candidate.part === part)) {
    added[sdk.name] = yield* sdkSpecifier(directory, Option.fromUndefinedOr(devDependencies["@minekube/oxlint"]), sdk.tarball);
  }
  for (const file of files) {
    yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true });
    yield* fs.copyFile(path.join(template, file), path.join(directory, file));
  }
  const edited = addToStack({ source, addition: additionOf(part, given.override) });
  if (Result.isSuccess(edited)) yield* fs.writeFileString(stackFile, edited.success);
  const sorted = Record.fromEntries(Array.sort(Record.toEntries({ ...dependencies, ...added }), Order.mapInput(Order.String, ([name]: readonly [string, string]) => name)));
  yield* fs.writeFileString(manifestFile, `${yield* Schema.encodeEffect(PackageJson)({ ...manifest, dependencies: sorted })}\n`);
  return { bundle: partBundle[part], files, linesToAdd: Result.getFailure(edited) } satisfies Added;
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
