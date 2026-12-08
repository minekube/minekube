/**
 * A bundle that declares itself in its own module, as an Effect-native Worker does: the module's default export is a
 * class made by `Minekube.Paper.Bundle<Self>()(name, { main: import.meta.url }, program)` (or `Minestom.Bundle`,
 * `Velocity.Bundle`), and the stack yields it (`yield* Game`) to place it with a `Deployment`.
 *
 * A bundle names no network, server or resource: it is shareable, and the stack places it. Its program is an Alchemy
 * Effectful Constructor (`Platform`, as an ECS task's is): the outer Effect runs when the stack plans, where
 * `ServerHost.run` only registers what runs on the server, and again on the server as the revision starts, where it
 * forks that into the revision's scope. What it needs besides `ServerHost` is the platform's server (`PaperServer`),
 * and what a stack provides (a Layer in the module, bindings in the next step).
 *
 * The class is for one platform: a Paper bundle does not go onto a Minestom server (`Deployment` does not compile).
 * Its resource builds the bundle's generated entry with Vite into a file and its digest in a deploy; in `alchemy dev`
 * it only writes the entry, which the `Deployment` watches and publishes on every save.
 */
import type { Connector } from "@minekube/network/Connector";
import type { MinestomServer } from "@minekube/minestom";
import type { PaperServer } from "@minekube/paper";
import type { VelocityServer } from "@minekube/velocity";
import { fileURLToPath } from "node:url";
import { isResolved } from "alchemy/Diff";
import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import { Platform, type PlatformProps } from "alchemy/Platform";
import * as Provider from "alchemy/Provider";
import type { Resource, ResourceLike } from "alchemy/Resource";
import { createHostRuntimeContext, type HostRuntimeContext } from "alchemy/Runtime/Process";
import type { ServerHost } from "alchemy/Runtime/ServerHost";
import { Array, Effect, Layer, Path, Predicate, Record, String } from "effect";
import { buildFailed, inputsOf, projectRootOf, sdks, sdkVersion, serverPlugins, writeEntry } from "./Build.ts";
import type { PlatformName } from "./Platform.ts";
import { type BuildServices, buildBundles, buildServices } from "./Vite.ts";

export interface BundleProps extends PlatformProps {
  /** The module with the bundle class: `import.meta.url`. */
  readonly main: string;
  /** What the program reads with `Config`, besides what the stack's own configuration gave it while it planned. */
  readonly env?: { readonly [name: string]: string };
}

/** The bundle as a stack gets it by yielding its class, and as a `Deployment` places it. */
export interface BundleAttributes<P extends PlatformName = PlatformName> {
  /** The bundle's name at the API: its id in the stack. */
  readonly name: string;
  readonly platform: P;
  /** The module, absolute. */
  readonly main: string;
  /** The project: the folder with the module's `package.json`, where Vite builds. */
  readonly root: string;
  /** The version of the platform's SDK the module is written against, as its project installed it. */
  readonly sdk: string | undefined;
  /** The generated entry the runtime's bundle is built from, relative to `root`. */
  readonly entry: string;
  /** What the program reads with `Config`. */
  readonly env: { readonly [name: string]: string };
  /** The digest of what a build reads: a change is a new build. */
  readonly inputs: string;
  /** The build, in a deploy: its directory with `minekube.json`. None in `alchemy dev`, which builds nothing here. */
  readonly directory: string | undefined;
  /** The built bundle's SHA-256 (the digest the API stores it under) and size in bytes. */
  readonly sha256: string | undefined;
  readonly bytes: number | undefined;
}

export interface PaperBundle extends Resource<"Minekube.Paper.Bundle", BundleProps, BundleAttributes<"paper">, never, Provider.Provider<PaperBundle>> {}
export interface MinestomBundle extends Resource<"Minekube.Minestom.Bundle", BundleProps, BundleAttributes<"minestom">, never, Provider.Provider<MinestomBundle>> {}
export interface VelocityBundle extends Resource<"Minekube.Velocity.Bundle", BundleProps, BundleAttributes<"velocity">, never, Provider.Provider<VelocityBundle>> {}

/** What a Paper bundle's program may need besides `ServerHost`: Paper's server, and the server's connector. */
type PaperServices = ServerHost | PaperServer | Connector;
/** What a Minestom bundle's program may need: Minestom's server and the connector. */
type MinestomServices = ServerHost | MinestomServer | Connector;
/** What a Velocity bundle's program may need: the proxy. */
type VelocityServices = ServerHost | VelocityServer;

const host = (type: string) => ({ createRuntimeContext: createHostRuntimeContext(type) });

/**
 * The namespace of every bundle's resource. A stack's state is one file per resource id, named after it, and a
 * case-insensitive file system holds `game` and `Game` as one file: a bundle `game` and a server `Game` would replace each
 * other on every save. Under `@bundles/`, a bundle's id meets no id of a resource a stack declares, whatever the case.
 */
const bundleNamespace = "@bundles/";

/** A bundle's name (its class's id) from its resource's id. */
const bundleNameOf = (id: string) => (String.startsWith(bundleNamespace)(id) ? String.slice(bundleNamespace.length)(id) : id);

/**
 * `platform`, with the id of each class it makes put under `bundleNamespace`. A class is made by calling the platform
 * (`Bundle<Self>()(id, props, program)`, or with the id and props at once): the id is the first argument of the call
 * that has one. The resource gets the namespaced id and its name stays the class's.
 */
const inNamespace = <P extends (...args: never[]) => unknown>(platform: P): P =>
  new Proxy(platform, {
    apply: (target, thisArg, args: ReadonlyArray<unknown>) => {
      const [first, ...rest] = args;
      const made = Reflect.apply(target, thisArg, typeof first === "string" ? [`${bundleNamespace}${first}`, ...rest] : args);
      return typeof made === "function" ? inNamespace(made) : made;
    },
  });

// oxlint-disable effecttsgo/missing-pipeable-signature -- Alchemy platforms: a module extends their result with its name, props and program.
/** A Paper bundle class: its program runs on Paper servers, with `PaperServer`. */
export const PaperBundle: Platform<PaperBundle, PaperServices, void, HostRuntimeContext> = inNamespace(Platform("Minekube.Paper.Bundle", host("Minekube.Paper.Bundle")));
/** A Minestom bundle class: its program runs on Minestom servers, with `MinestomServer`. */
export const MinestomBundle: Platform<MinestomBundle, MinestomServices, void, HostRuntimeContext> = inNamespace(Platform("Minekube.Minestom.Bundle", host("Minekube.Minestom.Bundle")));
/** A Velocity bundle class: its program runs on the proxy, with `VelocityServer`. */
export const VelocityBundle: Platform<VelocityBundle, VelocityServices, void, HostRuntimeContext> = inNamespace(Platform("Minekube.Velocity.Bundle", host("Minekube.Velocity.Bundle")));

// oxlint-enable effecttsgo/missing-pipeable-signature

/** The environment a bundle's program reads: what the stack gave it, as strings. */
const envOf = (props: BundleProps): { readonly [name: string]: string } => Record.filter(props.env ?? {}, Predicate.isString);

const extraOf = (id: string, platform: PlatformName, main: string) => `${id}\n${platform}\n${main}`;

/** What the three bundle resources share: the bundle's identity, and its build in a deploy. */
const providerOf = (platform: PlatformName, build: boolean) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<BuildServices>();
    const describe = (resourceId: string, props: BundleProps) =>
      Effect.gen(function* () {
        const id = bundleNameOf(resourceId);
        const path = yield* Path.Path;
        const main = fileURLToPath(props.main);
        const root = yield* projectRootOf(main);
        const sdk = yield* sdkVersion(path.dirname(main), sdks[platform].module);
        const env = envOf(props);
        // The project's files only where a build reads them: `alchemy dev` watches them itself.
        const inputs = yield* inputsOf(build ? root : undefined, env, extraOf(id, platform, main));
        return { name: id, platform, main, root, sdk, env, inputs };
      }).pipe(Effect.mapError(buildFailed), Effect.provideContext(context));
    return {
      // Other files or another environment are another build of the same bundle: an update, never a replacement.
      diff: Effect.fn(function* ({ id, news, output }) {
        if (!isResolved(news)) return undefined;
        const now = yield* describe(id, news);
        return output !== undefined && now.inputs === output.inputs ? undefined : ({ action: "update" } as const);
      }),
      reconcile: Effect.fn(function* ({ id, news }) {
        const described = yield* describe(id, news);
        const entry = yield* writeEntry(described.root, described, described.env).pipe(Effect.mapError(buildFailed), Effect.provideContext(context));
        if (!build) return { ...described, entry, directory: undefined, sha256: undefined, bytes: undefined };
        const outDir = `${described.root}/.minekube/alchemy/${described.name}`;
        const { bundles } = yield* buildBundles({ root: described.root, outDir, bundles: { [described.name]: { platform, entry } }, plugins: serverPlugins }).pipe(
          Effect.mapError(buildFailed),
          Effect.provideContext(context),
        );
        const made = Array.findFirst(bundles, (bundle) => bundle.name === described.name);
        if (made._tag === "None") return yield* buildFailed({ message: `Vite built no ${described.name}` });
        return { ...described, entry, directory: outDir, sha256: made.value.sha256, bytes: made.value.bytes };
      }),
      delete: () => Effect.void,
    };
  });

const dualProvider = <R extends ResourceLike>(platform: PlatformName, cls: Platform<R, any, any, any, any, any>) =>
  ProviderLayer.dual(cls, {
    live: () => Provider.effect(cls, providerOf(platform, true)).pipe(Layer.provide(buildServices)),
    local: () => Provider.effect(cls, providerOf(platform, false)).pipe(Layer.provide(buildServices)),
  });

export const bundleProviders = Layer.mergeAll(
  dualProvider("paper", PaperBundle),
  dualProvider("minestom", MinestomBundle),
  dualProvider("velocity", VelocityBundle),
);
