/**
 * The core the Vite plugin and `mk` share (docs/projects.md, "Ein Kern für Plugin und CLI"): read and check the
 * configuration, put each bundle's prelude first, build, install on the dev servers on every save. `vite build` and
 * `mk build` build through `buildApp` below; `vite dev` and `mk dev` both run `develop`. `mk` loads this module from
 * the project's own `@minekube/vite`, so the project's Vite builds, and calls it through the promises at the end.
 *
 * A bundle is one IIFE for GraalJS, as `Bun.build` made it before: Vite 8 builds it with Rolldown, one environment per
 * bundle, since Rolldown writes IIFE only for a single entry. Its entry is a virtual module: the platform's prelude,
 * then the entry's default export as `globalThis.minekubeBundle`, which the runtime reads.
 */
import { NodeServices } from "@effect/platform-node";
import { Array, Console, Effect, FileSystem, Layer, Option, Path, Queue, Record, Schema, Stream, String } from "effect";
import { Digest } from "effect/crypto";
import type { ConfigEnv, EnvironmentOptions, InlineConfig, Plugin, PluginOption, Rolldown, UserConfig, ViteBuilder } from "vite";
import { createBuilder, loadConfigFromFile } from "vite";
import {
  type Config,
  decodeConfig,
  describeRelease,
  environmentName,
  type Platform,
  platformNames,
  preludes,
  apiOf,
  releaseOf,
  releases,
  supportedForDev,
  type Versioned,
} from "./Config.ts";
import * as DevReport from "./DevReport.ts";
import { type DevServers, installBundle, readRelease, satisfies, typesFolder, typesFor } from "./Install.ts";
import * as Manifest from "./Manifest.ts";

export class BuildFailed extends Schema.TaggedError<BuildFailed, { readonly brand: unique symbol }>()("BuildFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** What the plugin tells the core through Vite: the checked configuration. */
export interface Api {
  readonly config: Config;
}

/** The plugin's name, by which the core finds it in a resolved configuration. */
export const pluginName = "minekube";

// Node's services, which Bun implements too: the plugin runs wherever Vite runs, on Bun for `mk`, on Node for a
// `vite dev` whose other plugins need Node, such as Cloudflare's, whose workerd Bun cannot reach.
const services = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto);

type Services = NodeServices.NodeServices | Digest.Digest;

/** Runs an effect of the core where Vite or `mk` calls in, as a promise. */
export const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.runPromise(Effect.provide(effect, services));

/** Starts an effect of the core where Vite calls in, to run until interrupted. */
export const fork = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.runFork(Effect.provide(effect, services));

/** Runs an effect of the core in a hook Vite calls synchronously. */
const runSync = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) => Effect.runSync(Effect.provide(effect, NodeServices.layer));

const message = (cause: unknown) => (cause instanceof Error ? cause.message : globalThis.String(cause));

const vite = <A>(what: string, evaluate: () => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => BuildFailed.make({ reason: `${what}: ${message(cause)}` }) });

const virtualPrefix = "virtual:minekube/";
const resolvedPrefix = "\0minekube:";

/** A bundle's entry and the prelude that goes before it (its platform's, unless named). */
interface Entry {
  readonly platform: Platform;
  readonly entry: string;
  readonly prelude?: string;
}

const literal = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/**
 * The module each bundle starts from, its entry resolved from `root`: the prelude first, then the entry's default
 * export as the bundle.
 */
const entryModules = Effect.fn("entryModules")(function* (root: string, bundles: Record.ReadonlyRecord<string, Entry>) {
  const path = yield* Path.Path;
  const modules = yield* Effect.forEach(Record.toEntries(bundles), ([name, bundle]) =>
    Effect.gen(function* () {
      const prelude = yield* literal(bundle.prelude ?? preludes[bundle.platform]);
      const entry = yield* literal(path.resolve(root, bundle.entry));
      return [name, Array.join([`import ${prelude};`, `import bundle from ${entry};`, "globalThis.minekubeBundle = bundle;", ""], "\n")] as const;
    }), { concurrency: 1 });
  return Record.fromEntries(modules);
}, Effect.orDie);

/** The virtual entries of `bundles`, `virtual:minekube/<name>`. */
export const entries = (bundles: Record.ReadonlyRecord<string, Entry>): Plugin => {
  let modules: Record.ReadonlyRecord<string, string> = {};
  return {
    name: `${pluginName}:entries`,
    configResolved: (config) => {
      modules = runSync(entryModules(config.root, bundles));
    },
    resolveId: (id) => (String.startsWith(virtualPrefix)(id) ? `${resolvedPrefix}${String.slice(virtualPrefix.length)(id)}` : undefined),
    load: (id) => (String.startsWith(resolvedPrefix)(id) ? modules[String.slice(resolvedPrefix.length)(id)] : undefined),
  };
};

/**
 * The Vite environment a bundle builds in. What GraalJS needs: one IIFE with every dependency inside, modern syntax
 * as it is, no `process` (Vite replaces `process.env.NODE_ENV` as for a browser), packages resolved as for a browser
 * (as `Bun.build` did, `target: "browser"`), and without the sources' doc comments, as Bun left them out.
 */
/** What a bundle builds for: `vite build` for players, `vite dev` (and `mk dev`) with Effect's development code. */
export type Mode = "production" | "development";

/** The mode Vite builds in, from its `mode`: anything but `production` builds as development. */
export const modeOf = (mode: string): Mode => (mode === "production" ? "production" : "development");

export const environment = ({ name, root, mode, sourcemap }: {
  readonly name: string;
  readonly root: string;
  readonly mode: Mode;
  /** Whether the build writes `<name>.js.map` beside the bundle (`profile.sourcemap`), which `mk profile` maps a profile's frames back to the sources with. */
  readonly sourcemap: boolean;
}): EnvironmentOptions => ({
  consumer: "server",
  keepProcessEnv: false,
  // The mode, not NODE_ENV, picks the `production` or `development` exports: Vite derives that from NODE_ENV, which
  // `vite dev` sets and `mk dev` does not, and both must build the same bundle.
  resolve: { noExternal: true, conditions: ["module", "browser", mode], mainFields: ["browser", "module", "main"] },
  define: { "process.env.NODE_ENV": mode === "production" ? "\"production\"" : "\"development\"" },
  build: {
    target: "esnext",
    minify: false,
    // "hidden" writes the map without the `//# sourceMappingURL` comment, so the bundle's bytes, and so its revision, are the same with or without it.
    sourcemap: sourcemap ? "hidden" : false,
    // The plugin empties the output once for all bundles, which share it.
    emptyOutDir: false,
    copyPublicDir: false,
    reportCompressedSize: false,
    rolldownOptions: {
      // The paths in the bundle's comments are the project's, wherever Vite runs from, so the same sources build the
      // same bytes, which are the same version.
      cwd: root,
      input: `${virtualPrefix}${name}`,
      output: { format: "iife", entryFileNames: `${name}.js`, codeSplitting: false, comments: { legal: true, annotation: false, jsdoc: false } },
    },
  },
});

/** The project root as Vite resolves the `root` of a configuration. */
export const projectRoot = (root: string | undefined) => runSync(Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.resolve(root ?? ".");
}));

/**
 * What the plugin adds to a build's configuration in `root`: an environment per bundle, built together by
 * `vite build`.
 */
export const buildConfig = ({ config, root, mode }: { readonly config: Config; readonly root: string; readonly mode: Mode }): UserConfig => ({
  builder: {},
  environments: Record.fromEntries(Array.map(Record.keys(config.bundles), (name) => [environmentName(name), environment({ name, root, mode, sourcemap: config.profile?.sourcemap ?? true })] as const)),
});

/**
 * `vite build`: every bundle's environment, then `minekube.json` beside them. The output directory is emptied first
 * if it lies in the project, as Vite empties it for one environment.
 */
export const buildApp = Effect.fn("buildApp")(function* (builder: ViteBuilder, config: Config) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = path.resolve(builder.config.root, builder.config.build.outDir);
  if (String.startsWith(`${builder.config.root}${path.sep}`)(outDir) && (yield* fs.exists(outDir))) yield* fs.remove(outDir, { recursive: true });
  const bundles = yield* Effect.forEach(Record.toEntries(config.bundles), ([name, bundle]) =>
    Effect.gen(function* () {
      const built = builder.environments[environmentName(name)];
      if (built === undefined) return yield* BuildFailed.make({ reason: `Vite has no environment ${environmentName(name)} for the bundle ${name}` });
      yield* vite(`Building ${name}`, () => builder.build(built));
      const directory = path.resolve(builder.config.root, built.config.build.outDir);
      const version = releaseOf(config, bundle.platform)?.version;
      return yield* Manifest.describeBundle(outDir, name, bundle.platform, version, path.relative(outDir, path.join(directory, `${name}.js`)));
    }), { concurrency: 1 });
  yield* fs.makeDirectory(outDir, { recursive: true });
  yield* Manifest.write(outDir, { bundles, targets: config.targets ?? {} });
  return { outDir, bundles };
});

const isPlugin = (value: unknown): value is Plugin => typeof value === "object" && value !== null && "name" in value;

const isApi = (value: unknown): value is Api => typeof value === "object" && value !== null && "config" in value;

/** The plugin among a configuration's plugins, nested as Vite allows. */
const findPlugin = (plugins: ReadonlyArray<unknown>): Plugin | undefined => {
  for (const plugin of plugins) {
    if (Array.isArray(plugin)) {
      const found = findPlugin(plugin);
      if (found !== undefined) return found;
    } else if (isPlugin(plugin) && plugin.name === pluginName) return plugin;
  }
  return undefined;
};

/** The configuration of the plugin in `plugins`, checked again: it may come from another copy of this package. */
const configIn = Effect.fn("configIn")(function* (root: string, plugins: ReadonlyArray<PluginOption>) {
  const api: unknown = findPlugin(plugins)?.api;
  if (!isApi(api)) return yield* BuildFailed.make({ reason: `${root} has no vite.config.ts with the minekube() plugin of @minekube/vite` });
  return yield* decodeConfig(api.config);
});

const buildEnv: ConfigEnv = { command: "build", mode: "production" };

/** The configuration of the project in `root`, from its `vite.config.ts`, without building. */
export const loadConfig = Effect.fn("loadConfig")(function* (root: string) {
  const loaded = yield* vite("Loading vite.config.ts", () => loadConfigFromFile(buildEnv, undefined, root, "warn"));
  if (loaded === null) return yield* BuildFailed.make({ reason: `${root} has no vite.config.ts: name the project's bundles there with the minekube() plugin of @minekube/vite` });
  return yield* configIn(root, loaded.config.plugins ?? []);
});

/** `vite build` of the project in `root`: `dist/` with the bundles and `minekube.json`. Returns the manifest. */
export const buildProject = Effect.fn("buildProject")(function* (root: string, inline: InlineConfig = {}) {
  const builder = yield* vite("Vite", () => createBuilder({ root, mode: "production", ...inline }));
  yield* configIn(root, builder.config.plugins);
  yield* vite("Building", () => builder.buildApp());
  const path = yield* Path.Path;
  const outDir = path.resolve(builder.config.root, builder.config.build.outDir);
  const { manifest } = yield* Manifest.read(outDir);
  return { outDir, manifest };
});

/** What `bundle` builds: `entry` of the project in `root`, with `prelude` first. */
export interface BundleOptions {
  readonly root: string;
  readonly entry: string;
  readonly prelude: string;
}

/**
 * One bundle, built as `vite build` builds a project's bundles, without the project's configuration: for a bundle no
 * `vite.config.ts` names, such as a test's bot.
 */
export const bundle = Effect.fn("bundle")(function* (options: BundleOptions) {
  const name = "bundle";
  const builder = yield* vite("Vite", () => createBuilder({
    root: options.root,
    configFile: false,
    logLevel: "warn",
    plugins: [entries({ [name]: { platform: "paper", entry: options.entry, prelude: options.prelude } })],
    builder: {},
    environments: { [name]: environment({ name, root: options.root, mode: "production", sourcemap: false }) },
    build: { write: false },
  }));
  const built = builder.environments[name];
  if (built === undefined) return yield* BuildFailed.make({ reason: "Vite made no environment for the bundle" });
  const output = yield* vite(`Building ${options.entry}`, () => builder.build(built));
  const results = Array.isArray(output) ? output : [output];
  const chunks = Array.flatMap(results, (result) => ("output" in result ? Array.flatMap(result.output, (file) => (file.type === "chunk" ? [file.code] : [])) : []));
  const [code] = chunks;
  if (code === undefined) return yield* BuildFailed.make({ reason: `Vite produced no bundle for ${options.entry}` });
  return code;
});

/** Where a project develops: its root, the configuration file Vite found there, and the dev servers. */
export interface DevOptions {
  readonly root: string;
  /** The `vite.config.ts` to build with; Vite looks in the root without it. */
  readonly configFile?: string | undefined;
  readonly servers: DevServers;
  /**
   * Called with each build that worked, after it is installed on the dev servers: `mk dev` deploys the server
   * bundles to the project's fixed instances in the dev network with it. A failure is logged, never fatal. It runs
   * beside the installs, never in their way: one at a time, with the newest build of each bundle, so a slow or hung
   * call never holds back the next save's install.
   */
  readonly onBuilt?: ((built: { readonly name: string; readonly platform: Platform; readonly source: string }) => Promise<void>) | undefined;
  /**
   * Called with what it reports (`DevReport`), instead of printing it: `mk dev` renders it as lines or as its
   * dashboard. Plain JSON, as the caller's Effect is another copy.
   */
  readonly onReport?: ((report: DevReport.DevReport) => void) | undefined;
}

/** Reports to `onReport`, or prints the report as its line without one. */
const reporter = (onReport: DevOptions["onReport"]) => (report: DevReport.DevReport) =>
  onReport === undefined
    ? (DevReport.failed(report) ? Console.error : Console.log)(DevReport.describe(report))
    : Effect.sync(() => onReport(report));

/** A build `develop` watched to its end, or how it failed. */
type Built =
  | { readonly _tag: "Built"; readonly name: string; readonly platform: Platform; readonly file: string; readonly duration: number }
  | { readonly _tag: "Failed"; readonly name: string };

const isWatcher = (output: unknown): output is Rolldown.RolldownWatcher =>
  typeof output === "object" && output !== null && "on" in output && "close" in output;

/** Each build of the bundle `name` in watch mode, from the first on, until the stream ends. */
const watch = (builder: ViteBuilder, root: string, name: string, platform: Platform) =>
  Stream.callback<Built, BuildFailed, Path.Path>((queue) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const built = builder.environments[environmentName(name)];
      if (built === undefined) return yield* BuildFailed.make({ reason: `Vite has no environment for the bundle ${name}` });
      const watcher = yield* Effect.acquireRelease(
        vite(`Watching ${name}`, () => builder.build(built)),
        (output) => (isWatcher(output) ? Effect.promise(() => output.close()) : Effect.void),
      );
      if (!isWatcher(watcher)) return yield* BuildFailed.make({ reason: "Vite did not watch: build.watch is off" });
      const file = path.resolve(root, built.config.build.outDir, `${name}.js`);
      watcher.on("event", (event) => {
        if (event.code === "BUNDLE_END") Queue.offerUnsafe(queue, { _tag: "Built", name, platform, file, duration: event.duration });
        else if (event.code === "ERROR") Queue.offerUnsafe(queue, { _tag: "Failed", name });
      });
    }));

/** Installs a build on the dev servers, and reports where. */
const installBuilt = (servers: DevServers, report: ReturnType<typeof reporter>) => (built: Built) =>
  Effect.gen(function* () {
    // Vite printed why already; the servers keep the last build that worked.
    if (built._tag === "Failed") return yield* Effect.as(report({ _tag: "BuildFailed", name: built.name }), Option.none<string>());
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(built.file);
    const installed = installBundle(servers, built.platform, built.name, source).pipe(Effect.flatMap((files) =>
      Effect.gen(function* () {
        const bytes = new TextEncoder().encode(source);
        const sha256 = yield* Manifest.sha256(bytes);
        yield* report({ _tag: "Installed", name: built.name, platform: built.platform, bytes: bytes.length, duration: built.duration, files, sha256 });
      })
    ));
    yield* installed.pipe(Effect.catch((error) => report({ _tag: "InstallFailed", name: built.name, reason: error.message })));
    // What onBuilt gets: the source read once, the one installed, never a file a newer build writes meanwhile.
    return Option.some(source);
  }).pipe(Effect.catch((error) => Effect.as(report({ _tag: "InstallFailed", name: built.name, reason: error.message }), Option.none<string>())));

/** The dev server a platform's bundles run on: its directory, as people call it, and the command that starts it. */
const devServerOf: { readonly [P in Versioned]: { readonly directory: "server" | "minestom" | "proxy"; readonly name: string; readonly command: string } } = {
  paper: { directory: "server", name: "server", command: "mk server" },
  minestom: { directory: "minestom", name: "Minestom server", command: "mk server" },
  velocity: { directory: "proxy", name: "proxy", command: "mk server --network" },
};

/**
 * Tells where the project's types or dev servers are not the platform version it names: `mk types` (which `mk dev`
 * runs first) generates the types, and `mk server` started in the project runs its version.
 */
const checkReleases = Effect.fn("checkReleases")(function* (root: string, config: Config, servers: DevServers) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [platform, wanted] of releases(config)) {
    const name = platformNames[platform];
    const types = typesFolder(root, platform);
    if (yield* fs.exists(path.join(types, "package.json"))) {
      const held = yield* readRelease(types);
      if (Option.isNone(held)) yield* Console.error(`${types} has no ${name} types yet: run \`mk types\` (mk dev does it first).`);
      else if (!typesFor(held.value, wanted)) {
        yield* Console.error(`${types} holds the types of ${name} ${describeRelease(held.value)}, vite.config.ts names ${describeRelease(wanted)}: run \`mk types\` (mk dev does it first).`);
      }
    }
    const dev = devServerOf[platform];
    const running = yield* readRelease(servers[dev.directory]);
    if (Option.isSome(running) && !satisfies(running.value, wanted)) {
      yield* Console.error(`The dev ${dev.name} last started with ${name} ${describeRelease(running.value)}, vite.config.ts names ${describeRelease(wanted)}: start \`${dev.command}\` again in the project to run it.`);
    }
  }
});

/**
 * `vite dev` and `mk dev`: says where the project's types or dev servers are not the platform version it names, then
 * builds every bundle in Vite's watch mode (into `.minekube/dev`, so `dist/` keeps what `vite build` made) and
 * installs each build on the dev servers, where the runtimes swap it in with players connected. Rolldown watches every module a bundle
 * imports, the SDKs' sources in a Minekube checkout included. Runs until interrupted.
 */
export const develop = Effect.fn("develop")(function* (options: DevOptions) {
  const builder = yield* vite("Vite", () => createBuilder({
    root: options.root,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
    mode: "development",
    logLevel: "warn",
    build: { outDir: ".minekube/dev", watch: {} },
  }));
  const config = yield* configIn(options.root, builder.config.plugins);
  yield* supportedForDev(config);
  yield* checkReleases(options.root, config, options.servers);
  if (config.dev?.join !== undefined) yield* Console.log(`The dev server joins ${config.dev.join} at ${yield* apiOf(config, Option.none())} when mk server starts it here (dev.join).`);
  const builds = Stream.mergeAll(Array.map(Record.toEntries(config.bundles), ([name, { platform }]) => watch(builder, options.root, name, platform)), { concurrency: "unbounded" });
  const report = reporter(options.onReport);
  yield* report({ _tag: "Watching", bundles: Record.keys(config.bundles) });
  const { onBuilt } = options;
  // What onBuilt has yet to get: the newest build of each bundle, and a wake-up for the one fiber that hands them over.
  const pending = new Map<string, { readonly name: string; readonly platform: Platform; readonly source: string }>();
  const wake = yield* Queue.sliding<void>(1);
  if (onBuilt !== undefined) {
    const handOver = (built: { readonly name: string; readonly platform: Platform; readonly source: string }) =>
      Effect.tryPromise({ try: () => onBuilt(built), catch: (cause) => BuildFailed.make({ reason: globalThis.String(cause) }) }).pipe(
        Effect.catch((error) => Console.error(`${built.name}: ${error.message}`)),
      );
    yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
      yield* Queue.take(wake);
      const next = [...pending.values()];
      pending.clear();
      yield* Effect.forEach(next, handOver, { concurrency: 1, discard: true });
    })));
  }
  yield* Stream.runForEach(builds, (built) =>
    Effect.flatMap(installBuilt(options.servers, report)(built), (source) =>
      Option.isNone(source) || onBuilt === undefined || built._tag === "Failed" ? Effect.void : Effect.suspend(() => {
        pending.set(built.name, { name: built.name, platform: built.platform, source: source.value });
        return Queue.offer(wake, undefined);
      })));
}, Effect.scoped);

// The core as `mk` calls it from the project's own copy: promises, as Vite's own API, so that two copies of Effect
// never share a value. What comes back is JSON that `mk` decodes.

/** `mk build`: builds the project in `root`; the output directory and the manifest. */
export const build = (root: string) => run(buildProject(root));

/** The configuration of the project in `root`. */
export const config = (root: string) => run(loadConfig(root));

/** `mk dev`: develops the project until `signal` aborts. */
export const dev = (options: DevOptions & { readonly signal?: AbortSignal }) =>
  Effect.runPromise(Effect.provide(develop(options), services), options.signal === undefined ? undefined : { signal: options.signal });

/** One bundle of `entry` with `prelude`, as a test builds a bot. */
export const buildBundle = (options: BundleOptions) => run(bundle(options));
