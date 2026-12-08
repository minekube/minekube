/**
 * A version and where it runs, as the API has them: the two resources a `Deployment` declares in a deploy.
 *
 * `Version`: built bundles uploaded to a network as one immutable revision (`POST /v1/revisions` without a selector, as
 * `mk versions upload`); new bundles are a new revision. `Rollout`: the servers of the network a selector picks run a
 * revision (`POST /v1/revisions` with it, as `mk versions deploy`); deleting it ends it (`DELETE /v1/revisions`).
 */
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect, Option, Schema, String } from "effect";
import { MinekubeApi } from "./Api.ts";
import { buildFailed } from "./Build.ts";
import * as Manifest from "./Manifest.ts";
import { deployable } from "./PlatformRelease.ts";
import type { PlatformName } from "./Platform.ts";
import type { BuildServices } from "./Vite.ts";

/** A built bundle, as a Version takes it from a bundle resource's attributes. */
export interface VersionBundle {
  readonly name: string;
  readonly platform: PlatformName;
  /** The directory of the build, with its `minekube.json`: none where nothing was built. */
  readonly directory: string | undefined;
  readonly sha256: string | undefined;
}

/** A server's platform and its version. */
export interface PlatformRun {
  readonly platform: PlatformName;
  readonly version: string;
}

/** The version `platform` runs at on the servers: the first server's of it, none where the deployment names no servers. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- looks a platform up in a list; neither is the subject.
export const versionOn = (platforms: ReadonlyArray<PlatformRun>, platform: PlatformName) =>
  Array.findFirst(platforms, (run) => run.platform === platform).pipe(Option.map((run) => run.version), Option.getOrUndefined);

export interface VersionProps {
  readonly network: string;
  readonly bundles: ReadonlyArray<VersionBundle>;
  /** The platforms the servers of the deployment run, with their versions, which the bundles are published with; none for a selector. */
  readonly platforms: ReadonlyArray<PlatformRun>;
  /** Describes the version, as `mk deploy --message` does. */
  readonly message?: string;
}

export interface VersionAttributes {
  readonly network: string;
  /** The revision: the digest of its bundles. */
  readonly id: string;
}

export interface Version extends Resource<"Minekube.Version", VersionProps, VersionAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Version = Resource<Version>("Minekube.Version");

/** A bundle that was not built: `alchemy dev` does not build a version, a deploy does. */
export class NotBuilt extends Schema.TaggedError<NotBuilt, { readonly brand: unique symbol }>()("MinekubeBundleNotBuilt", { bundle: Schema.String }) {
  override get message() {
    return `The bundle ${this.bundle} was not built: a version is made of a deploy's builds`;
  }
}

export const VersionProvider = Provider.effect(Version, Effect.gen(function* () {
  const api = yield* MinekubeApi;
  const context = yield* Effect.context<BuildServices>();
  return {
    stables: ["network"],
    diff: ({ news, olds }) => Effect.sync(() => (isResolved(news) && news.network !== olds.network ? { action: "replace" as const } : undefined)),
    reconcile: Effect.fn(function* ({ news }) {
      const sources = yield* Effect.forEach(news.bundles, (bundle) =>
        Effect.gen(function* () {
          if (bundle.directory === undefined || bundle.sha256 === undefined) return yield* NotBuilt.make({ bundle: bundle.name });
          // What was built and tested is what goes up: each file checked against the digest its build gave.
          const read = yield* Manifest.read(bundle.directory);
          const source = Array.findFirst(read.sources, (built) => built.name === bundle.name);
          if (source._tag === "None" || source.value.sha256 !== bundle.sha256) return yield* buildFailed({ message: `${bundle.name} in ${bundle.directory} changed since its build: deploy again` });
          return { name: bundle.name, platform: bundle.platform, source: source.value.source, version: versionOn(news.platforms, bundle.platform) };
        }), { concurrency: 1 }).pipe(Effect.provideContext(context));
      const revision = yield* api.call((client) => client.admin.publish({
        payload: {
          network: news.network,
          bundles: Array.flatMap(sources, ({ name, platform, source, version }) => (deployable(platform) ? [{ name, platform, source, ...(version === undefined ? {} : { version }) }] : [])),
          ...(news.message === undefined ? {} : { message: news.message }),
        },
      }));
      return { network: news.network, id: revision.id };
    }),
    // A revision stays in the network's history, as every earlier one does.
    delete: () => Effect.void,
  };
}));

/** The selector as the API takes it: empty for every server. */
export const apiSelector = (selector: string) => (selector === "*" ? "" : selector);

/**
 * Whether a bundle built against SDK `sdk` runs on runtime `runtime`: the same major version (the same minor while
 * the major is 0), and the runtime no older. A bundle that names no SDK version runs anywhere.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a predicate of two versions; neither is the subject.
export const compatible = (sdk: string | undefined, runtime: string) => {
  if (sdk === undefined) return true;
  const parts = (version: string) => {
    const [major, minor, patch] = Array.map(String.split(".")(String.replace(/[-+].*$/, "")(version)), (part) => Number.parseInt(part, 10) || 0);
    return [major ?? 0, minor ?? 0, patch ?? 0] as const;
  };
  const [a0, a1, a2] = parts(sdk);
  const [b0, b1, b2] = parts(runtime);
  if (a0 !== b0 || (a0 === 0 && a1 !== b1)) return false;
  return b1 > a1 || (b1 === a1 && b2 >= a2);
};

/** What the bundles need of the servers' runtimes: the SDK versions they were built against, and the runtimes' versions. */
export interface Requires {
  readonly sdks: ReadonlyArray<string | undefined>;
  readonly runtimes: ReadonlyArray<string>;
}

export class RuntimeTooOld extends Schema.TaggedError<RuntimeTooOld, { readonly brand: unique symbol }>()("MinekubeRuntimeIncompatible", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** Refuses bundles a runtime cannot run: each SDK against each runtime. */
export const checkRequires = (requires: Requires) => {
  const refused = Array.flatMap(requires.runtimes, (runtime) =>
    Array.flatMap(requires.sdks, (sdk) => (compatible(sdk, runtime) || sdk === undefined ? [] : [{ sdk, runtime }])));
  const [first] = refused;
  return first === undefined
    ? Effect.void
    : Effect.fail(RuntimeTooOld.make({ reason: `The runtime ${first.runtime} does not run bundles built against SDK ${first.sdk}: pin a runtime for them, or build them against its SDK` }));
};

export interface RolloutProps {
  readonly network: string;
  /** `"*"` for every server of the network, or a label selector such as `role=lobby`. */
  readonly selector: string;
  /** The revision they run: a `Version`'s `id`. */
  readonly version: string;
  /** What its bundles need of the servers' runtimes; checked before the servers get them. */
  readonly requires?: Requires;
}

export interface RolloutAttributes {
  readonly network: string;
  readonly selector: string;
  readonly version: string;
}

export interface Rollout extends Resource<"Minekube.Rollout", RolloutProps, RolloutAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Rollout = Resource<Rollout>("Minekube.Rollout");

export const RolloutProvider = Provider.effect(Rollout, Effect.gen(function* () {
  const api = yield* MinekubeApi;
  return {
    stables: ["network", "selector"],
    // Another network or selector is another rollout; another version is this one rolled forward (or back). A bundle
    // the runtime cannot run fails the plan, when the runtime is known by then.
    diff: Effect.fn(function* ({ news, olds }) {
      if (!isResolved(news)) return undefined;
      if (news.requires !== undefined) yield* checkRequires(news.requires);
      return news.network !== olds.network || news.selector !== olds.selector ? { action: "replace" as const } : undefined;
    }),
    reconcile: Effect.fn(function* ({ news }) {
      if (news.requires !== undefined) yield* checkRequires(news.requires);
      yield* api.call((client) => client.admin.publish({ payload: { network: news.network, selector: apiSelector(news.selector), revision: news.version } }));
      return { network: news.network, selector: news.selector, version: news.version };
    }),
    delete: Effect.fn(function* ({ output }) {
      yield* api.call((client) => client.admin.unpublish({ query: { network: output.network, selector: apiSelector(output.selector) } })).pipe(
        Effect.catchIf((error) => error.status === 404, () => Effect.void),
      );
    }),
  };
}));
