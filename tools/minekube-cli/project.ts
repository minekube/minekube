/**
 * A Minekube project as `mk` sees it: its `vite.config.ts`, built and developed by the project's own `@minekube/vite`
 * and Vite, so `mk build` is `vite build` and `mk dev` is `vite dev` (docs/projects.md, "Ein Kern für Plugin und
 * CLI"). `mk` loads that core from the project and calls it through promises, as two copies of Effect share no value,
 * and decodes what comes back. The CLI itself bundles no Vite.
 */
import { Config } from "@minekube/vite/Config";
import { Manifest } from "@minekube/vite/Manifest";
import { Array, Effect, FileSystem, Option, Path, Schema } from "effect";

export class ProjectFailed extends Schema.TaggedError<ProjectFailed, { readonly brand: unique symbol }>()("ProjectFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

// Each a type guard that checks what it can: that the core exports a function by that name. The core's own types
// say what it takes; what it returns is decoded below.
const builds = Schema.declare((u): u is (root: string) => Promise<unknown> => typeof u === "function");
const develops = Schema.declare((u): u is (options: {
  readonly root: string;
  readonly servers: { readonly server: string; readonly minestom: string; readonly proxy: string; readonly clients: string };
  readonly signal?: AbortSignal;
  readonly onBuilt?: (built: { readonly name: string; readonly platform: string; readonly source: string }) => Promise<void>;
  readonly onReport?: (report: unknown) => void;
}) => Promise<unknown> => typeof u === "function");
const bundles = Schema.declare((u): u is (options: { readonly root: string; readonly entry: string; readonly prelude: string }) => Promise<unknown> => typeof u === "function");

const Core = Schema.Struct({ build: builds, config: builds, dev: develops, buildBundle: bundles });

const Built = Schema.Struct({ outDir: Schema.String, manifest: Manifest });

/** `@minekube/vite/core` as the project in `root` resolves it. */
const core = Effect.fn("core")(function* (root: string) {
  const resolved = yield* Effect.try({
    try: () => Bun.resolveSync("@minekube/vite/core", root),
    catch: () => ProjectFailed.make({ reason: `${root} has no @minekube/vite: every project from mk init has it, with a vite.config.ts that names its bundles` }),
  });
  const module = yield* Effect.tryPromise({
    try: () => import(resolved),
    catch: (cause) => ProjectFailed.make({ reason: `Loading ${resolved}: ${String(cause)}` }),
  });
  return yield* Schema.decodeUnknownEffect(Core)(module).pipe(
    Effect.mapError(() => ProjectFailed.make({ reason: `${resolved} is no Minekube core: update @minekube/vite` })),
  );
});

const call = <A>(what: string, evaluate: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => ProjectFailed.make({ reason: cause instanceof Error ? cause.message : `${what}: ${String(cause)}` }) });

/**
 * Sets MINEKUBE_API to `value`, or unsets it, and gives back what it was. Written, not read as `Config`: the project's
 * `vite.config.ts` runs with its own copy of Effect, and the environment is all the two copies share.
 */
/* oxlint-disable effecttsgo/process-env */
const swapApi = (value: string | undefined): string | undefined => {
  const before = process.env.MINEKUBE_API;
  if (value === undefined) delete process.env.MINEKUBE_API;
  else process.env.MINEKUBE_API = value;
  return before;
};
/* oxlint-enable effecttsgo/process-env */

/**
 * MINEKUBE_API as `api` while `effect` runs, as it was after: the project's `vite.config.ts` runs in this process, and
 * `issuer()` there reads it, so a backend built for `mk deploy --api` trusts the API it is deployed to.
 */
const withApi = <A, E, R>(api: Option.Option<string>, effect: Effect.Effect<A, E, R>) =>
  Option.match(api, {
    onNone: () => effect,
    onSome: (url) => Effect.acquireUseRelease(Effect.sync(() => swapApi(url)), () => effect, (before) => Effect.sync(() => swapApi(before))),
  });

/** `vite build` of the project in `directory`, for the API `api` when one is given: its `dist/` and the manifest there. */
export const build = Effect.fn("build")(function* (directory: string, api: Option.Option<string> = Option.none()) {
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  const { build } = yield* core(root);
  const built = yield* withApi(api, call("Building", () => build(root)));
  return yield* Schema.decodeUnknownEffect(Built)(built).pipe(Effect.mapError((error) => ProjectFailed.make({ reason: `The build of ${root}: ${error.message}` })));
});

/** The configuration of the project in `directory`, from its `vite.config.ts`. */
export const config = Effect.fn("config")(function* (directory: string) {
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  const { config } = yield* core(root);
  const loaded = yield* call("Loading vite.config.ts", () => config(root));
  return yield* Schema.decodeUnknownEffect(Config)(loaded).pipe(Effect.mapError((error) => ProjectFailed.make({ reason: `vite.config.ts of ${root}: ${error.message}` })));
});

/**
 * `vite dev` of the project in `directory`, installing on `servers` and calling `onBuilt` with each build, until
 * interrupted. What it reports (`DevReport`, decoded by the caller) goes to `onReport`, as JSON from the core's copy.
 */
export const dev = Effect.fn("dev")(function* (
  directory: string,
  servers: { readonly server: string; readonly minestom: string; readonly proxy: string; readonly clients: string },
  onBuilt: ((built: { readonly name: string; readonly platform: string; readonly source: string }) => Promise<void>) | undefined,
  onReport: (report: unknown) => void,
) {
  const path = yield* Path.Path;
  const root = path.resolve(directory);
  const { dev } = yield* core(root);
  yield* call("Developing", (signal) => dev({ root, servers, signal, onReport, ...(onBuilt === undefined ? {} : { onBuilt }) }));
});

/**
 * Bundles `entry` of `project` for a Minekube runtime: `prelude` first, then the entry's default export as the bundle,
 * as `vite build` builds a project's bundles. For a bundle no `vite.config.ts` names, such as a test's bot.
 */
export const buildBundle = Effect.fn("buildBundle")(function* (project: string, entry: string, prelude: string) {
  const path = yield* Path.Path;
  const root = path.resolve(project);
  const { buildBundle } = yield* core(root);
  const source = yield* call(`Building ${entry}`, () => buildBundle({ root, entry: path.resolve(root, entry), prelude }));
  return yield* Schema.decodeUnknownEffect(Schema.String)(source).pipe(Effect.mapError(() => ProjectFailed.make({ reason: `Building ${entry} gave no bundle` })));
});

/** The names Vite finds a configuration under. */
const configFiles = ["vite.config.js", "vite.config.mjs", "vite.config.ts", "vite.config.cjs", "vite.config.mts", "vite.config.cts"];

/** The configuration of the project in `directory`, if it has a `vite.config.*`; none if it is no project. */
export const configIfAny = Effect.fn("configIfAny")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* Effect.filter(configFiles, (file) => Effect.orElseSucceed(fs.exists(path.join(directory, file)), () => false));
  if (!Array.isReadonlyArrayNonEmpty(found)) return Option.none<Config>();
  const loaded = yield* config(directory);
  return Option.some(loaded);
});
