/**
 * Builds a bundle with Vite, with no `vite.config.ts` read: a stack's `Bundle` and `Game` (alchemy deploy and alchemy
 * dev) and the tests' bots build through here, and `mk` builds the same way.
 *
 * A bundle is one IIFE for GraalJS, as `Bun.build` made it before: Vite 8 builds it with Rolldown, one builder per
 * bundle, since Rolldown writes IIFE only for a single entry. Its entry is a virtual module: the platform's prelude,
 * then the entry's default export as `globalThis.minekubeBundle`, which the runtime reads.
 */
import { NodeServices } from "@effect/platform-node";
import { Array, Console, Effect, FileSystem, Layer, Path, Queue, Record, Schema, Stream, String } from "effect";
import { Digest } from "effect/crypto";
import type { EnvironmentOptions, InlineConfig, Plugin, PluginOption, Rolldown } from "vite";
import { createBuilder } from "vite";
import * as Manifest from "./Manifest.ts";
import type { Platform } from "./PlatformRelease.ts";

export class BuildFailed extends Schema.TaggedError<BuildFailed, { readonly brand: unique symbol }>()("BuildFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** What a build runs on: Node's services, which Bun implements too, and Web Crypto for digests. */
export const buildServices = Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto);
export type BuildServices = Layer.Success<typeof buildServices>;

/** Runs an effect of the build where a promise is wanted. */
export const run = <A, E>(effect: Effect.Effect<A, E, BuildServices>) => Effect.runPromise(Effect.provide(effect, buildServices));

/** Runs an effect of the build in a hook Vite calls synchronously. */
const runSync = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) => Effect.runSync(Effect.provide(effect, NodeServices.layer));

const message = (cause: unknown) => (cause instanceof Error ? cause.message : globalThis.String(cause));

const vite = <A>(what: string, evaluate: () => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => BuildFailed.make({ reason: `${what}: ${message(cause)}` }) });

/** The module every bundle of a platform starts with: the Web globals its runtime lacks, then its SDK's setup. */
export const preludes: { readonly [P in Platform]: string } = {
  paper: "@minekube/paper/prelude",
  minestom: "@minekube/minestom/prelude",
  velocity: "@minekube/velocity/prelude",
  client: "@minekube/client/prelude",
};

const pluginName = "minekube";
const virtualPrefix = "virtual:minekube/";
const resolvedPrefix = "\0minekube:";

/** The Vite environment each bundle's builder has: one, whatever the bundle is called. */
const environmentName = "bundle";

/** A bundle's entry and the prelude that goes before it (its platform's, unless named). */
export interface Entry {
  readonly platform: Platform;
  /** The module whose default export is the bundle (`Paper.make`, `Minestom.make`, `Velocity.make`, `Client.make`), from the root. */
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

/** What a bundle builds for: players (`production`), or `alchemy dev` and `mk dev` with Effect's development code. */
export type Mode = "production" | "development";

/**
 * The Vite environment a bundle builds in. What GraalJS needs: one IIFE with every dependency inside, modern syntax
 * as it is, no `process` (Vite replaces `process.env.NODE_ENV` as for a browser), packages resolved as for a browser
 * (as `Bun.build` did, `target: "browser"`), and without the sources' doc comments, as Bun left them out.
 */
export const environment = ({ name, root, mode, sourcemap }: {
  readonly name: string;
  readonly root: string;
  readonly mode: Mode;
  /** Whether the build writes `<name>.js.map` beside the bundle, which `mk profile` maps a profile's frames back to the sources with. */
  readonly sourcemap: boolean;
}): EnvironmentOptions => ({
  consumer: "server",
  keepProcessEnv: false,
  // The mode, not NODE_ENV, picks the `production` or `development` exports: Vite derives that from NODE_ENV, which
  // `alchemy dev` and `mk dev` do not set, and both must build the same bundle.
  resolve: { noExternal: true, conditions: ["module", "browser", mode], mainFields: ["browser", "module", "main"] },
  define: { "process.env.NODE_ENV": mode === "production" ? "\"production\"" : "\"development\"" },
  build: {
    target: "esnext",
    minify: false,
    // "hidden" writes the map without the `//# sourceMappingURL` comment, so the bundle's bytes, and so its version,
    // are the same with or without it; the manifest names the bundle only, so no deploy uploads the map.
    sourcemap: sourcemap ? "hidden" : false,
    // A build empties the output once, for all its bundles, which share it.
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

/** Where Vite builds a bundle: the builder of one bundle, which no `vite.config.ts` configures. */
const builderOf = (options: {
  readonly root: string;
  readonly name: string;
  readonly bundle: Entry;
  readonly mode: Mode;
  readonly plugins?: ReadonlyArray<PluginOption> | undefined;
  readonly build: NonNullable<InlineConfig["build"]>;
  /** Whether a source map goes beside the bundle: for builds that write their bundles to files. */
  readonly sourcemap: boolean;
}) =>
  vite("Vite", () => createBuilder({
    root: options.root,
    configFile: false,
    mode: options.mode,
    logLevel: "warn",
    plugins: [entries({ [options.name]: options.bundle }), ...(options.plugins ?? [])],
    builder: {},
    environments: { [environmentName]: environment({ name: options.name, root: options.root, mode: options.mode, sourcemap: options.sourcemap }) },
    build: options.build,
  })).pipe(
    Effect.flatMap((builder) => {
      const built = builder.environments[environmentName];
      return built === undefined ? Effect.fail(BuildFailed.make({ reason: `Vite made no environment for the bundle ${options.name}` })) : Effect.succeed({ builder, built });
    }),
  );

/** A bundle to build: its entry, with the version of its platform it is built for. */
export interface BundleToBuild extends Entry {
  /** The platform's version, which the manifest records with the bundle (`Paper`'s `version`); client bundles have none. */
  readonly version?: string | undefined;
}

/** What `buildBundles` builds. */
export interface BuildOptions {
  /** The project's folder, which entries resolve from. */
  readonly root: string;
  /** Where the bundles and `minekube.json` go. Emptied first if it lies in the root. */
  readonly outDir: string;
  readonly bundles: Record.ReadonlyRecord<string, BundleToBuild>;
  /** Plugins besides the entries, such as what puts `@minekube/alchemy` as a server sees it in place of the stack's. */
  readonly plugins?: ReadonlyArray<PluginOption>;
}

/**
 * Every bundle into `outDir`, then `minekube.json` beside them. The output directory is emptied first if it lies in
 * the root, as Vite empties it for one environment.
 */
export const buildBundles = Effect.fn("buildBundles")(function* (options: BuildOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(options.root);
  const outDir = path.resolve(root, options.outDir);
  if (String.startsWith(`${root}${path.sep}`)(outDir) && (yield* fs.exists(outDir))) yield* fs.remove(outDir, { recursive: true });
  const bundles = yield* Effect.forEach(Record.toEntries(options.bundles), ([name, { version, ...bundle }]) =>
    Effect.gen(function* () {
      const { builder, built } = yield* builderOf({ root, name, bundle, mode: "production", plugins: options.plugins, build: { outDir }, sourcemap: true });
      yield* vite(`Building ${name}`, () => builder.build(built));
      return yield* Manifest.describeBundle(outDir, name, bundle.platform, version, `${name}.js`);
    }), { concurrency: 1 });
  yield* fs.makeDirectory(outDir, { recursive: true });
  yield* Manifest.write(outDir, { bundles });
  return { outDir, bundles };
});

/** What `bundle` builds: `entry` of the project in `root`, with `prelude` first. */
export interface BundleOptions {
  readonly root: string;
  readonly entry: string;
  readonly prelude: string;
  /** Plugins besides the entry, such as `serverPlugins` of `Build.ts` for a bundle class. */
  readonly plugins?: ReadonlyArray<PluginOption> | undefined;
}

/** One bundle, built as `buildBundles` builds them, to its source in memory: such as a test's bot. */
export const bundle = Effect.fn("bundle")(function* (options: BundleOptions) {
  const { builder, built } = yield* builderOf({
    root: options.root,
    name: "bundle",
    bundle: { platform: "paper", entry: options.entry, prelude: options.prelude },
    mode: "production",
    plugins: options.plugins,
    build: { write: false },
    sourcemap: false,
  });
  const output = yield* vite(`Building ${options.entry}`, () => builder.build(built));
  const results = Array.isArray(output) ? output : [output];
  const chunks = Array.flatMap(results, (result) => ("output" in result ? Array.flatMap(result.output, (file) => (file.type === "chunk" ? [file.code] : [])) : []));
  const [code] = chunks;
  if (code === undefined) return yield* BuildFailed.make({ reason: `Vite produced no bundle for ${options.entry}` });
  return code;
});

/** One bundle of `entry` with `prelude`, as a promise. */
export const buildBundle = (options: BundleOptions) => run(bundle(options));

/** A build in watch mode, to its end, or how it failed. */
export type Watched =
  | { readonly _tag: "Built"; readonly name: string; readonly platform: Platform; readonly source: string; readonly duration: number }
  | { readonly _tag: "Failed"; readonly name: string };

type Finished =
  | { readonly _tag: "Built"; readonly name: string; readonly platform: Platform; readonly file: string; readonly duration: number }
  | { readonly _tag: "Failed"; readonly name: string };

const isWatcher = (output: unknown): output is Rolldown.RolldownWatcher =>
  typeof output === "object" && output !== null && "on" in output && "close" in output;

/** Each build of the bundle `name` in watch mode, from the first on, until the stream ends. */
const watchBundle = (options: { readonly root: string; readonly outDir: string; readonly name: string; readonly bundle: Entry; readonly plugins?: ReadonlyArray<PluginOption> | undefined }) =>
  Stream.callback<Finished, BuildFailed, Path.Path>((queue) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { name, bundle: entry } = options;
      const { builder, built } = yield* builderOf({
        root: options.root,
        name,
        bundle: entry,
        mode: "development",
        plugins: options.plugins,
        build: { outDir: options.outDir, watch: {} },
        sourcemap: true,
      });
      const watcher = yield* Effect.acquireRelease(
        vite(`Watching ${name}`, () => builder.build(built)),
        (output) => (isWatcher(output) ? Effect.promise(() => output.close()) : Effect.void),
      );
      if (!isWatcher(watcher)) return yield* BuildFailed.make({ reason: "Vite did not watch: build.watch is off" });
      const file = path.resolve(options.root, options.outDir, `${name}.js`);
      watcher.on("event", (event) => {
        if (event.code === "BUNDLE_END") Queue.offerUnsafe(queue, { _tag: "Built", name, platform: entry.platform, file, duration: event.duration });
        else if (event.code === "ERROR") Queue.offerUnsafe(queue, { _tag: "Failed", name });
      });
    }));

/** What `watch` and `develop` watch. */
export interface WatchOptions {
  readonly root: string;
  readonly bundles: Record.ReadonlyRecord<string, Entry>;
  /** Where the builds go, from the root: `.minekube/dev` by default, so a deploy's output keeps what it built. */
  readonly outDir?: string;
  /** Plugins besides the entries. */
  readonly plugins?: ReadonlyArray<PluginOption>;
}

/**
 * Every bundle built in Vite's watch mode, each build of each as it ends, with the source it wrote read once, so a
 * newer build never changes what a build's consumer has. Rolldown watches every module a bundle imports, the SDKs'
 * sources in a Minekube checkout included. A build that fails is `Failed`: Vite printed why already. Runs until the
 * stream ends.
 */
export const watch = (options: WatchOptions): Stream.Stream<Watched, BuildFailed, FileSystem.FileSystem | Path.Path> =>
  Stream.mergeAll(Array.map(Record.toEntries(options.bundles), ([name, bundle]) => watchBundle({ root: options.root, outDir: options.outDir ?? ".minekube/dev", name, bundle, plugins: options.plugins })), { concurrency: "unbounded" }).pipe(
    Stream.mapEffect((finished): Effect.Effect<Watched, BuildFailed, FileSystem.FileSystem> =>
      finished._tag === "Failed"
        ? Effect.succeed(finished)
        : FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.readFileString(finished.file)),
          Effect.mapBoth({
            onFailure: (error) => BuildFailed.make({ reason: error.message }),
            onSuccess: (source): Watched => ({ _tag: "Built", name: finished.name, platform: finished.platform, source, duration: finished.duration }),
          }),
        )),
  );

/** A build that worked. */
export type Built = Extract<Watched, { readonly _tag: "Built" }>;

/**
 * `watch`, handing each build that worked to `onBuilt`, which runs beside the builds, never in their way: one at a
 * time, with the newest build of each bundle, so a slow or hung call never holds back the next save's. A failure of
 * `onBuilt` is logged, never fatal. Runs until interrupted.
 */
export const develop = <E extends { readonly message: string }, R>(options: WatchOptions & { readonly onBuilt: (built: Built) => Effect.Effect<void, E, R> }) =>
  Effect.gen(function* () {
    const pending = new Map<string, Built>();
    const wake = yield* Queue.sliding<void>(1);
    const handOver = (built: Built) => options.onBuilt(built).pipe(Effect.catch((error) => Console.error(`${built.name}: ${error.message}`)));
    yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
      yield* Queue.take(wake);
      const next = [...pending.values()];
      pending.clear();
      yield* Effect.forEach(next, handOver, { concurrency: 1, discard: true });
    })));
    yield* Stream.runForEach(watch(options), (built) =>
      built._tag === "Failed" ? Effect.void : Effect.suspend(() => {
        pending.set(built.name, built);
        return Queue.offer(wake, undefined);
      }));
  }).pipe(Effect.scoped);
