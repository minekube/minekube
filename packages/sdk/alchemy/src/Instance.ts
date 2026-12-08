/**
 * A managed instance of a network: a name, a spec and a desired state, which a host the network grants runs
 * (`PUT`, `PATCH` and `DELETE /v1/networks/:network/instances/:name`). A new spec is a new generation, which the host
 * replaces the instance with; its volumes stay. Most stacks declare servers (`Server`), through a host's contract where it has one, whose
 * schema says what the instance may ask for.
 */
import type { Desired, EnsureRequest, Spec, Wake } from "@minekube/network/Instances";
import type { Labels } from "@minekube/network/LabelSelector";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import { MinekubeApi } from "./Api.ts";

export interface InstanceProps {
  readonly network: string;
  /** A DNS label: `<name>.<network>.<domain>` reaches it. */
  readonly name: string;
  readonly spec: Spec;
  /** Its labels, which pick the bundles it runs; `minekube.com/entry: "true"` makes it where players land. */
  readonly labels?: Labels;
  /** `onRoute` (the API's default): a player's login wakes it; `manual`: only a start does. */
  readonly wake?: Wake;
  /** Running or Stopped when it is created; the API's default is Running. */
  readonly initially?: Desired;
  /** Stop or replace it even with players on, when a change needs that. */
  readonly force?: boolean;
}

export interface InstanceAttributes {
  readonly network: string;
  readonly name: string;
  /** Grows with each new spec. */
  readonly generation: number;
}

export interface Instance extends Resource<"Minekube.Instance", InstanceProps, InstanceAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Instance = Resource<Instance>("Minekube.Instance");

export const InstanceProvider =
  Provider.effect(Instance, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const get = (network: string, name: string) =>
      api.call((client) => client.instances.get({ params: { network, ref: name }, query: {} })).pipe(
        Effect.map((record) => (record._tag === "Managed" ? { network, name, generation: record.generation } : undefined)),
        Effect.catchIf((error) => error.status === 404, () => Effect.undefined),
      );
    return {
      stables: ["network", "name"],
      // A name in a network is the instance: another one is another instance.
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        return news.network !== olds.network || news.name !== olds.name ? { action: "replace" as const } : undefined;
      }),
      read: Effect.fn(function* ({ olds }) {
        return yield* get(olds.network, olds.name);
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        const { network, name, spec, labels, wake, initially, force } = news;
        const existing = output === undefined ? undefined : yield* get(network, name);
        if (existing === undefined) {
          const request: EnsureRequest = { spec, ...(labels === undefined ? {} : { labels }), ...(wake === undefined ? {} : { wake }), ...(initially === undefined ? {} : { initially }) };
          const made = yield* api.call((client) => client.instances.ensure({ params: { network, ref: name }, payload: request }));
          return { network, name, generation: made.generation };
        }
        // What set changes, all at once: a new spec is a new generation, the same one changes nothing.
        const changed = yield* api.call((client) => client.instances.set({
          params: { network, ref: name },
          payload: { spec, labels: labels ?? {}, ...(wake === undefined ? {} : { wake }), ...(force === undefined ? {} : { force }) },
        }));
        return { network, name, generation: changed.generation };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.instances.delete({ params: { network: output.network, ref: output.name }, query: {} })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
