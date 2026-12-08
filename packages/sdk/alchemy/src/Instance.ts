/**
 * A managed instance of a network, the only server resource: `Minekube.Instance("main", { network, spec: Paper.spec({
 * memoryMiB: 1536 }), wake: "always" })`. Its props are what the Minekube API's `EnsureRequest` is (the `spec`, its
 * `labels`, `wake` and `initially`) and the `network`, nothing of its own: a stack declares what `mk instances ensure`
 * would and what a bundle's code (`Instances`) can ask, the spec typed by the platform's package (`Paper.spec`,
 * `Minestom.spec`). The resource's id is the instance's name, as a DNS label (`WorldData` is `world-data`).
 *
 * The provider owns it declaratively, through the API as `mk` calls it: a plan reads the network's host first and
 * refuses what it can tell the API would (a platform version it does not serve, a class it lacks, more memory or volumes
 * than the grant gives) before anything is applied, `ensure` creates it, a new spec, labels or wake is `set` (a new spec is a
 * new generation, which the host replaces it with, its volumes kept), and `delete` deletes it. The API stays the
 * enforcement: a plan that cannot read the hosts, or where the network has none yet (its default host is granted with
 * the first instance), leaves the checking to it. What the grant allows less than the instance asks for, its wake, is
 * no refusal but a `WakeLimited` condition, which the plan logs.
 *
 * An instance is an `InstanceOf<P>`, typed by the spec's platform: a `Deployment` of Paper bundles runs on Paper
 * instances only, and a Minestom bundle does not compile for one.
 */
import { conditionsOf, type GrantedHost, InstanceName, type EnsureRequest, type InstancePlatform, type Spec, type StatusCondition, unsupportedBy } from "@minekube/network/Instances";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect, Order, Record, Schema } from "effect";
import { MinekubeApi } from "./Api.ts";
import { dnsLabelOf } from "./Names.ts";
import { type NetworkRef, networkName } from "./Network.ts";
import type { PlatformName } from "./Platform.ts";

/** What a stack declares: the API's `EnsureRequest` for the instance, and the network it is in. */
export interface InstanceProps<P extends InstancePlatform = InstancePlatform> extends Omit<EnsureRequest, "spec"> {
  /** The network the instance is in: its resource, or its name. */
  readonly network: NetworkRef;
  /** What it runs, typed by its platform: `Paper.spec(...)` or `Minestom.spec(...)`. */
  readonly spec: Spec<P>;
}

/** What the resource holds: the request, the network by its name, and the instance's name. */
export interface InstanceResourceProps extends EnsureRequest {
  readonly network: string;
  /** A DNS label: `<name>.<network>.<domain>` reaches it. */
  readonly name: string;
}

export interface InstanceAttributes {
  readonly network: string;
  readonly name: string;
  /** Grows with each new spec. */
  readonly generation: number;
  /** What the API's status says besides the phase: where the grant allows a weaker wake than the instance asks for. */
  readonly conditions: ReadonlyArray<StatusCondition>;
}

export interface Instance extends Resource<"Minekube.Instance", InstanceResourceProps, InstanceAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
const InstanceResource = Resource<Instance>("Minekube.Instance");

/**
 * An instance for platform `P`, as deployments name where they run. `~runs` is contravariant: an instance of Paper
 * is no instance of Minestom, nor one for Paper and Velocity bundles together.
 */
export interface InstanceOf<P extends PlatformName> {
  /** The network it is in: its name, or what the network resource says of it. */
  readonly network: Input<string>;
  readonly name: string;
  /** The platform it runs, and its version: the bundles published to it name that version. */
  readonly platform: P;
  readonly version: string;
  readonly "~runs"?: (platform: P) => void;
}

/** A plan or an apply the API would refuse, or this provider can tell it would: what is wrong with the instance. */
export class InstanceRefused extends Schema.TaggedError<InstanceRefused, { readonly brand: unique symbol }>()("MinekubeInstanceRefused", { instance: Schema.String, reason: Schema.String }) {
  override get message() {
    return `${this.instance}: ${this.reason}`;
  }
}

/** The host a network runs new instances on: the first by id, as the API picks it. */
const hostOf = (hosts: ReadonlyArray<GrantedHost>) => Array.head(Array.sort(hosts, Order.mapInput(Order.String, (granted: GrantedHost) => granted.host)));

/**
 * What a plan can tell of `props` against the network's `hosts`, before the API is called: why the API would refuse
 * it (`refused`), and what its status will say (`conditions`). Only what the grant and the capabilities hold: the
 * running instances and the volumes of others are the API's to count.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- checks an instance's props against a network's hosts: neither is the subject.
export const checkAgainst = (props: Pick<InstanceResourceProps, "name" | "spec" | "wake">, hosts: ReadonlyArray<GrantedHost>) => {
  const host = hostOf(hosts);
  if (host._tag === "None") return { refused: undefined, conditions: [] as ReadonlyArray<StatusCondition> };
  const { grant, capabilities } = host.value;
  const { spec } = props;
  const volumes = Array.reduce(Record.values(spec.volumes ?? {}), 0, (total, volume) => total + volume.sizeMiB);
  const refused = unsupportedBy(spec, capabilities)
    ?? (spec.resources.memoryMiB > grant.maxMemoryMiB ? `${spec.resources.memoryMiB} MiB of memory is more than the network's grant gives (${grant.maxMemoryMiB} MiB)` : undefined)
    ?? (volumes > grant.maxVolumeMiB ? `${volumes} MiB of volumes is more than the network's grant gives (${grant.maxVolumeMiB} MiB)` : undefined);
  return { refused, conditions: conditionsOf(props.wake ?? "onRoute", grant) };
};

export const InstanceProvider =
  Provider.effect(InstanceResource, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const get = (network: string, name: string) =>
      api.call((client) => client.instances.get({ params: { network, ref: name }, query: {} })).pipe(
        Effect.map((record) => (record._tag === "Managed" ? { network, name, generation: record.generation, conditions: record.conditions ?? [] } : undefined)),
        Effect.catchIf((error) => error.status === 404, () => Effect.undefined),
      );
    /** The plan's check: the name, then the host's capabilities and the grant. A host list that cannot be read is no reason to refuse. */
    const check = Effect.fn("Instance.check")(function* (props: InstanceResourceProps) {
      if (!Schema.is(InstanceName)(props.name)) {
        return yield* InstanceRefused.make({ instance: props.name, reason: "an instance's name is a DNS label (lowercase letters, digits and -, up to 63 characters): name the resource's id so" });
      }
      const hosts = yield* api.call((client) => client.instances.hosts({ params: { network: props.network } })).pipe(
        Effect.orElseSucceed((): ReadonlyArray<GrantedHost> => []),
      );
      const checked = checkAgainst(props, hosts);
      if (checked.refused !== undefined) return yield* InstanceRefused.make({ instance: props.name, reason: checked.refused });
      yield* Effect.forEach(checked.conditions, (condition) => Effect.logWarning(`${props.name}: ${condition.type}: ${condition.reason}`), { concurrency: 1, discard: true });
    });
    return {
      stables: ["network", "name"],
      // A name in a network is the instance: another one is another instance. What else changes is `set`, after the plan checked it.
      diff: Effect.fn(function* ({ news, olds }) {
        if (!isResolved(news)) return undefined;
        if (news.network !== olds.network || news.name !== olds.name) return { action: "replace" as const };
        yield* check(news);
        return undefined;
      }),
      read: Effect.fn(function* ({ olds, output }) {
        if (output === undefined && isResolved(olds)) yield* check(olds);
        return yield* get(olds.network, olds.name);
      }),
      reconcile: Effect.fn(function* ({ news, output, session }) {
        const { network, name, spec, labels, wake, initially } = news;
        yield* check(news);
        const existing = output === undefined ? undefined : yield* get(network, name);
        const made = existing === undefined
          ? yield* api.call((client) => client.instances.ensure({
            params: { network, ref: name },
            payload: { spec, ...(labels === undefined ? {} : { labels }), ...(wake === undefined ? {} : { wake }), ...(initially === undefined ? {} : { initially }) },
          }))
          // What set changes, all at once: a new spec is a new generation, the same one changes nothing.
          : yield* api.call((client) => client.instances.set({ params: { network, ref: name }, payload: { spec, labels: labels ?? {}, wake: wake ?? "onRoute" } }));
        const conditions = made.conditions ?? [];
        yield* Effect.forEach(conditions, (condition) => session.note(`${name}: ${condition.type}: ${condition.reason}`), { concurrency: 1, discard: true });
        return { network, name, generation: made.generation, conditions };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.instances.delete({ params: { network: output.network, ref: output.name }, query: {} })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));

/** What declaring an instance in a stack is: an effect of the stack's providers, answering the instance. */
type Declared<P extends InstancePlatform> = Effect.Effect<InstanceOf<P>, never, Provider.Provider<Instance>>;

/** Declares the instance: `id` is its name (`WorldData` is `world-data`), `props` the API's request for it and its network. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares a resource: a stack calls it with its id and props.
export const Instance = <P extends InstancePlatform>(id: string, props: InstanceProps<P>): Declared<P> => {
  const name = dnsLabelOf(id);
  const { network, spec, labels, wake, initially } = props;
  return Effect.map(
    InstanceResource(id, { network: networkName(network), name, spec, ...(labels === undefined ? {} : { labels }), ...(wake === undefined ? {} : { wake }), ...(initially === undefined ? {} : { initially }) }),
    (): InstanceOf<P> => ({ network: networkName(network), name, platform: spec.platform, version: spec.version }),
  );
};
