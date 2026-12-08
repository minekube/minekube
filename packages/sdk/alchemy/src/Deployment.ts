/**
 * Where a bundle runs: `Deployment("Lobby", { bundles: [yield* Game], network, on: [server] })` builds the bundles, makes
 * a version of them at the network and has its servers run it. Not a resource of its own but the resources it declares
 * under its id, as Alchemy's `StaticSite` is:
 *
 * - `alchemy deploy`: a `Version` of the bundles built by their classes' resources, a `Rollout` of it to the servers.
 *   The plan shows each: a bundle whose files changed, the new version, the rollout moved forward.
 * - `alchemy dev` (`mk dev`): one `DeploymentDev`, which Vite's watch runs in Alchemy's sidecar, and every build that
 *   worked goes to the network as a version, which its servers swap in with players connected. Any stage can run this
 *   way: the loop is the same against `mk api` on this machine or Minekube's.
 *
 * It runs `on` instances (a list of `Instance`s of the bundles' platform) or on what a selector picks (`"*"` for every
 * server of the network, `game=bedwars`): a selector gets the bundles' platform label (`minekube.com/platform=paper`)
 * added, so a deployment of Paper bundles never selects a Velocity proxy. Several deployments on one server are several
 * games on it: it runs the bundles of each. The bundles' classes are each for one platform: a Paper bundle on a Minestom
 * instance does not compile. A bundle built against an SDK that the Minekube release of the stack (`@minekube/alchemy`),
 * whose runtimes the servers run, does not support is refused before anything deploys.
 */
import { instanceLabel, platformLabel } from "@minekube/network/Registry";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as LocalProvider from "alchemy/Local/LocalProvider";
import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Namespace from "alchemy/Namespace";
import * as Provider from "alchemy/Provider";
import { isResourceOfType, Resource } from "alchemy/Resource";
import type { Resource as ResourceOf } from "alchemy/Resource";
import { Array, Effect, Layer, Record, Ref, Schema, String } from "effect";
import { MinekubeApi } from "./Api.ts";
import { buildFailed, serverPlugins } from "./Build.ts";
import type { BundleAttributes } from "./Bundle.ts";
import * as Manifest from "./Manifest.ts";
import type { InstanceOf } from "./Instance.ts";
import { type NetworkRef, networkName } from "./Network.ts";
import type { PlatformName } from "./Platform.ts";
import { deployable } from "./PlatformRelease.ts";
import { releaseVersion } from "./ReleasedApi.ts";
import { apiSelector, checkRequires, type PlatformRun, type Requires, Rollout, RolloutProvider, Version, VersionProvider, versionOn } from "./Version.ts";
import { type BuildServices, type Built, buildServices, develop } from "./Vite.ts";

/** A bundle as a deployment places it: what yielding its class gave, for platform `P`. */
export type BundleOf<P extends PlatformName> = ResourceOf<string, any, BundleAttributes<P>, any, any>;

export interface DeploymentProps<P extends PlatformName> {
  /** The bundles: what yielding their classes gave (`yield* Game`), each for the platform of the servers. */
  readonly bundles: ReadonlyArray<BundleOf<P>>;
  readonly network: NetworkRef;
  /**
   * Where it runs: instances declared in the stack for the same platform (`Instance`), or `"*"` for every server of
   * the network, or a label selector such as `game=bedwars`, which the bundles' platform label is added to.
   */
  readonly on: ReadonlyArray<InstanceOf<NoInfer<P>>> | string;
  /** Describes each version, as `mk deploy --message` does. */
  readonly message?: string;
}

/** What a deployment reads of an instance: not its `~runs` marker, which only the types use. */
type AnyInstance = Omit<InstanceOf<PlatformName>, "~runs">;

/**
 * The selector `on` names: the instances' labels, or the selector itself with the platform label of the `bundles` added
 * (`"*"` is the platform label alone), so two deployments of different platforms on one selector are two rollouts.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a selector from where it runs and the platforms: neither is the subject.
export const selectorOf = (on: ReadonlyArray<AnyInstance> | string, bundlePlatforms: ReadonlyArray<PlatformName>) => {
  if (typeof on !== "string") return `${instanceLabel} in (${Array.join(Array.map(on, (instance) => instance.name), ",")})`;
  const platforms = Array.dedupe(Array.filter(bundlePlatforms, deployable));
  const label = platforms.length === 0 ? undefined : platforms.length === 1 ? `${platformLabel}=${Array.join(platforms, "")}` : `${platformLabel} in (${Array.join(platforms, ",")})`;
  const selected = on === "*" ? "" : on;
  return label === undefined ? on : selected === "" ? label : `${selected},${label}`;
};

/** The resource type of each platform's bundle class: what tells a bundle's platform while the stack is declared, before any build. */
const bundleTypes: { readonly [P in PlatformName]: string } = { paper: "Minekube.Paper.Bundle", minestom: "Minekube.Minestom.Bundle", velocity: "Minekube.Velocity.Bundle" };

/** The platforms of `bundles`, each once. */
const platformsOfBundles = (bundles: ReadonlyArray<BundleOf<PlatformName>>): ReadonlyArray<PlatformName> =>
  Array.filter(Array.fromIterable(["paper", "minestom", "velocity"] as const), (platform) => Array.some(bundles, (bundle) => isResourceOfType(bundle, bundleTypes[platform])));

/**
 * The namespace of every deployment's resources, so none meets a resource a stack declares: the state files of a stack
 * are named after its resources' ids, and a case-insensitive file system holds `Game` and `game` as one.
 */
const deploymentNamespace = "@deployments";

/** Declares the deployment: its version and rollout, or in `alchemy dev` its watch. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares resources: a stack calls it with its id and props.
export const Deployment = <P extends PlatformName>(id: string, props: DeploymentProps<P>) =>
  Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;
    const network = networkName(props.network);
    const selector = selectorOf(props.on, platformsOfBundles(props.bundles));
    const instances: ReadonlyArray<AnyInstance> = typeof props.on === "string" ? [] : props.on;
    const platforms = Array.map(instances, (instance) => ({ platform: instance.platform, version: instance.version }));
    // The servers run the runtimes of the release the stack is: a bundle built against a newer SDK does not run on them.
    const requires = { requires: { sdks: Array.map(props.bundles, (bundle) => bundle.sdk), runtimes: [releaseVersion] } };
    if (dev) {
      const watch = yield* DeploymentDev("Dev", {
        bundles: Array.map(props.bundles, (bundle) => ({ name: bundle.name, platform: bundle.platform, root: bundle.root, entry: bundle.entry })),
        platforms,
        network,
        selector,
        ...requires,
      }).pipe(Namespace.push(id), Namespace.push(deploymentNamespace));
      return { network: watch.network, selector: watch.selector, version: watch.version };
    }
    const version = yield* Version("Version", {
      network,
      bundles: Array.map(props.bundles, (bundle) => ({ name: bundle.name, platform: bundle.platform, directory: bundle.directory, sha256: bundle.sha256 })),
      platforms,
      ...(props.message === undefined ? {} : { message: props.message }),
    }).pipe(Namespace.push(id), Namespace.push(deploymentNamespace));
    const rollout = yield* Rollout("Rollout", { network, selector, version: version.id, ...requires }).pipe(Namespace.push(id), Namespace.push(deploymentNamespace));
    return { network: rollout.network, selector: rollout.selector, version: rollout.version };
  });

export interface DeploymentDevProps {
  readonly bundles: ReadonlyArray<{ readonly name: string; readonly platform: PlatformName; readonly root: string; readonly entry: string }>;
  /** The platforms the servers run, with their versions, which the published bundles name. */
  readonly platforms: ReadonlyArray<PlatformRun>;
  readonly network: string;
  readonly selector: string;
  /** The SDKs the bundles were built against and the runtimes the servers run, to refuse a bundle one cannot run. */
  readonly requires?: Requires;
}

export interface DeploymentDevAttributes {
  readonly network: string;
  readonly selector: string;
  readonly version: string;
}

export interface DeploymentDev extends Resource<"Minekube.DeploymentDev", DeploymentDevProps, DeploymentDevAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const DeploymentDev = Resource<DeploymentDev>("Minekube.DeploymentDev");

/** Bundles of one deployment that do not share a project: Vite watches one. */
export class SeveralProjects extends Schema.TaggedError<SeveralProjects, { readonly brand: unique symbol }>()("MinekubeSeveralProjects", { roots: Schema.Array(Schema.String) }) {
  override get message() {
    return `The bundles of one deployment must come from one project, these come from ${Array.join(this.roots, ", ")}: place each project's bundles with its own Deployment`;
  }
}

/**
 * The deployment in `alchemy dev`: Vite watches the project, and each build that worked goes to the network as a
 * version with the newest build of every other bundle, so the selector always runs all of them.
 */
export const DeploymentDevLocal = LocalProvider.make(
  DeploymentDev,
  import.meta.resolve("./DeploymentLocal.ts"),
  Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const context = yield* Effect.context<BuildServices>();
    return {
      start: Effect.fn(function* ({ news }) {
        if (news.requires !== undefined) yield* checkRequires(news.requires);
        const roots = Array.dedupe(Array.map(news.bundles, (bundle) => bundle.root));
        const [root] = roots;
        if (root === undefined || roots.length > 1) return yield* SeveralProjects.make({ roots });
        const bundles = Record.fromEntries(Array.map(news.bundles, (bundle) => [bundle.name, { platform: bundle.platform, entry: bundle.entry }] as const));
        const latest = yield* Ref.make(new Map<string, Manifest.Source>());
        const wanted = Array.length(Array.filter(news.bundles, (bundle) => deployable(bundle.platform)));
        const onBuilt = (built: Built) =>
          Effect.gen(function* () {
            if (!deployable(built.platform)) return;
            const bytes = new TextEncoder().encode(built.source);
            const sha256 = yield* Manifest.sha256(bytes);
            const version = versionOn(news.platforms, built.platform);
            const all = yield* Ref.updateAndGet(latest, (sources) =>
              new Map(sources).set(built.name, { name: built.name, platform: built.platform, ...(version === undefined ? {} : { version }), file: `${built.name}.js`, sha256, bytes: bytes.length, source: built.source }));
            // Every bundle once before the first version, so the selector never runs a part of the game.
            if (all.size < wanted) return;
            const published = yield* api.call((client) => client.admin.publish({
              payload: {
                network: news.network,
                selector: apiSelector(news.selector),
                bundles: Array.flatMap([...all.values()], ({ name, platform, source, version: built }) => (deployable(platform) ? [{ name, platform, source, ...(built === undefined ? {} : { version: built }) }] : [])),
              },
            }));
            yield* Effect.logInfo(`${built.name} built: ${news.network} runs version ${String.slice(0, 12)(published.id)} on ${news.selector}`);
          });
        yield* develop({ root, bundles, plugins: serverPlugins, onBuilt }).pipe(
          Effect.mapError(buildFailed),
          Effect.provideContext(context),
          Effect.forkScoped,
        );
        return { network: news.network, selector: news.selector, version: "dev:watching" };
      }),
    };
  }),
);

/** `DeploymentDev` outside `alchemy dev`: the Deployment declares it in dev only. */
const DeploymentDevLive = Provider.effect(DeploymentDev, Effect.succeed({
  reconcile: () => Effect.die("Minekube.DeploymentDev runs in alchemy dev only: a deploy declares the deployment's Version and Rollout"),
  delete: () => Effect.void,
}));

export const DeploymentDevProvider = ProviderLayer.dual(DeploymentDev, { live: () => DeploymentDevLive, local: () => DeploymentDevLocal.pipe(Layer.provide(buildServices)) });

export const deploymentProviders = Layer.mergeAll(VersionProvider, RolloutProvider).pipe(Layer.provide(buildServices), Layer.merge(DeploymentDevProvider));
