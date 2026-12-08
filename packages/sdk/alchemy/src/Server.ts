/**
 * A server of a network, typed by the platform it runs (Paper or Minestom: a proxy is no managed instance yet): a
 * managed `Instance` whose spec runs that platform release, which a host the network grants runs.
 *
 * Without `host` the network's granted host places it, with `memoryMiB`: on this machine in `alchemy dev` the process
 * host `mk dev` grants the network, on Minekube's API Cloud Games' free tier unless another host. With a host contract
 * (`Host.make`) `run` is typed by it: another platform or version does not compile, more than the host gives fails the
 * plan with the host's reason, before any call, and the API and the host check again.
 *
 * A server is a `ServerOf<"paper">`, which a `Deployment` of Paper bundles runs on, and which one of Minestom bundles
 * cannot (`Deployment({ on: [server] })`). Several deployments run on one server: it runs the bundles of each.
 */
import { type Desired, type Spec, volumeRoot, type Wake } from "@minekube/network/Instances";
import type { Labels } from "@minekube/network/LabelSelector";
import { entryLabel } from "@minekube/network/Registry";
import type { Input } from "alchemy/Input";
import type * as Provider from "alchemy/Provider";
import { isResource } from "alchemy/Resource";
import { Effect, Schema } from "effect";
import { type Envelope, type Host, type Platforms, Refused } from "./Host.ts";
import { Instance } from "./Instance.ts";
import type { Network } from "./Network.ts";
import type { Minestom, Paper, PlatformName } from "./Platform.ts";
import type { Runtime } from "./Runtime.ts";
import type { Volume } from "./Volume.ts";

/** A network as a stack names it: its resource, or its name. */
export type NetworkRef = Network | Input<string>;

/** The name of a network named by `network`: a resource's name, or the name itself. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- picks a name out of a resource or a name: no subject to pipe.
export const networkName = (network: NetworkRef): Input<string> => (isResource(network) ? network.name : network);

/** A platform resource a server runs. */
export type ServerPlatform = Paper | Minestom;

/** The platform's name as a type: `Paper` is `"paper"`, `Minestom` is `"minestom"`. */
export type NameOf<R extends ServerPlatform> = R extends Paper ? "paper" : "minestom";

/**
 * A server for platform `P`, as deployments name the servers they run on. `~runs` is contravariant: a server for
 * Paper is no server for Minestom, nor for Paper and Velocity bundles together.
 */
export interface ServerOf<P extends PlatformName> {
  readonly network: Input<string>;
  readonly name: string;
  /** The platform it runs, and its version: the bundles published to it name that version. */
  readonly platform: Input<PlatformName>;
  readonly version: Input<string>;
  /** The version of the Minekube runtime it runs, where the stack declared it. */
  readonly runtime: Input<string> | undefined;
  readonly "~runs"?: (platform: P) => void;
}

interface ServerBase<R extends ServerPlatform> {
  readonly platform: R;
  readonly network: NetworkRef;
  /** A DNS label: `<name>.<network>.<domain>` reaches it. */
  readonly name: string;
  /** The Minekube runtime it runs its bundles with; a deployment checks its bundles against it. */
  readonly runtime?: Runtime;
  /** Where players of the network land: `minekube.com/entry`. */
  readonly entry?: boolean;
  /**
   * A volume of the network (`Volume`), mounted at `/data`: the server's world and key stay in it when a new spec
   * replaces the server, and when the stack does.
   */
  readonly volume?: Volume;
  readonly labels?: Labels;
  readonly wake?: Wake;
  readonly initially?: Desired;
  /** Stop or replace it even with players on, when a change needs that. */
  readonly force?: boolean;
}

/** A server on the network's granted host, with what every host has to give: memory. */
export interface PlainServerProps<R extends ServerPlatform> extends ServerBase<R> {
  readonly host?: undefined;
  readonly memoryMiB: number;
}

/** A host's `run` without what the platform resource says: the platform and its version. */
export type RunOf<Run> = Omit<Run, "platform" | "version">;

/**
 * A server on `host`, with `run` as that host's contract types it. The platform and its version are the platform
 * resource's (`Host.paper(host)`), so `run` is the rest: memory, JVM settings, what the host's schema adds.
 */
export interface HostedServerProps<R extends ServerPlatform, Run, Runs extends Platforms> extends ServerBase<R> {
  readonly host: Host<Run, Runs>;
  readonly run: NoInfer<RunOf<Run>>;
}

/** `run` as a host's schema decodes it, or the host's refusal, before any call. */
const decoded = <Run, Runs extends Platforms>(host: Host<Run, Runs>, platform: ServerPlatform, run: RunOf<Run>) =>
  // oxlint-disable-next-line effecttsgo/prefer-typed-schema-decoder -- the host's `Run` less two fields, put back here; the types cannot tell it is whole.
  Schema.decodeUnknownEffect(host.run)({ ...run, platform: platform.platform, version: platform.version }).pipe(
    Effect.mapError((error) => Refused.make({ host: host.name, reason: error.message })),
    Effect.orDie,
  );

/**
 * What the Minekube API's spec holds of a server today: the platform and its version, and the memory. The spec
 * envelope `{ kind: "minecraft/v1", run }`, which carries the rest of what a host's `run` says (JVM settings, online
 * mode, a volume, always on) and the runtime to install, is not in the API yet (ALCHEMY-PLAN.md, API primitive 4).
 */
// TODO(envelope): send `runtime` and the host's whole `run` once the API takes `{ kind, run }`; until then a host's
// `spec` maps what it can, and the runtime is the host image's (a dev server's, the checkout's).
const specOf = (platform: ServerPlatform, memoryMiB: number) => ({
  platform: platform.platform,
  version: platform.version,
  resources: { memoryMiB },
});

/** What of a host's `run` today's spec holds: the platform, its version and the memory. */
const Basics = Schema.Struct({ platform: Schema.Literals(["paper", "minestom"]), version: Schema.String, memoryMiB: Schema.Int });

/**
 * A host's spec as today's API takes it. A spec stays as it is; an envelope is mapped to the spec, which holds the
 * platform, the version and the memory of its `run`, and nothing else of it.
 */
// TODO(envelope): send the envelope itself once the API takes it; the JVM settings, online mode and always-on of a run
// are dropped until then.
const specOfHost = (made: Spec | Envelope) =>
  "kind" in made
    ? Schema.decodeUnknownEffect(Basics)(made.run).pipe(
      Effect.map((basics): Spec => ({ platform: basics.platform, version: basics.version, resources: { memoryMiB: basics.memoryMiB } })),
      Effect.orDie,
    )
    : Effect.succeed(made);

/** `spec` with the volume mounted at `/data`, if the server has one. */
const withVolume = <S extends object>(spec: S, volume: Volume | undefined) =>
  volume === undefined ? spec : { ...spec, volumes: { [volumeRoot]: { name: volume.name, sizeMiB: volume.sizeMiB } } };

/** The spec of a server: from its memory, or from what its host's contract makes of `run`, with its volume. */
const specFor = <R extends ServerPlatform, Run, Runs extends Platforms>(props: PlainServerProps<R> | HostedServerProps<R, Run, Runs>) =>
  Effect.gen(function* () {
    if (props.host === undefined) return withVolume(specOf(props.platform, props.memoryMiB), props.volume);
    const run = yield* decoded(props.host, props.platform, props.run);
    const spec = yield* specOfHost(props.host.spec(run));
    return withVolume(spec, props.volume);
  });

/** What declaring a server in a stack is: an effect of the stack's providers, answering the server. */
type Declared<P extends PlatformName> = Effect.Effect<ServerOf<P>, never, Provider.Provider<Instance>>;

/** Declares the server: an instance running the platform release. */
// oxlint-disable effecttsgo/missing-pipeable-signature -- declares resources: a stack calls it with its id and props.
export function Server<R extends ServerPlatform>(id: string, props: PlainServerProps<R>): Declared<NameOf<R>>;
export function Server<R extends ServerPlatform, Run, Runs extends Platforms>(id: string, props: HostedServerProps<R, Run, Runs>): Declared<NameOf<R>>;
export function Server<R extends ServerPlatform, Run, Runs extends Platforms>(id: string, props: PlainServerProps<R> | HostedServerProps<R, Run, Runs>) {
  return Effect.gen(function* () {
    const spec = yield* specFor(props);
    const labels = props.entry === true ? { ...props.labels, [entryLabel]: "true" } : props.labels;
    const network = networkName(props.network);
    yield* Instance(id, {
      network,
      name: props.name,
      spec,
      ...(labels === undefined ? {} : { labels }),
      ...(props.wake === undefined ? {} : { wake: props.wake }),
      ...(props.initially === undefined ? {} : { initially: props.initially }),
      ...(props.force === undefined ? {} : { force: props.force }),
    });
    return {
      network,
      name: props.name,
      platform: props.platform.platform,
      version: props.platform.version,
      runtime: props.runtime?.version,
    } satisfies ServerOf<NameOf<R>>;
  });
}
// oxlint-enable effecttsgo/missing-pipeable-signature
