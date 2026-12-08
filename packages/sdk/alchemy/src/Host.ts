/**
 * A host as a stack sees it: a name at the API, and the schema of what an instance may ask of it. A host is a module
 * anyone writes (ours for Cloud Games on Kubernetes, a hoster's, one for processes on a laptop), not a class of ours:
 * `Host.make` with its schema, and `Server({ host, run })` declares servers on it, typed by that schema. A spec the schema
 * does not allow is a compile error where the types can tell (another platform, a version it does not run) and a
 * failed plan where only the schema's checks can (more memory than it gives), before anything reaches the API, which
 * checks again, as the host does when it runs the instance.
 *
 * A host also says which platforms it runs, at which version (`runs`): `Host.paper(host)` is that
 * platform as a resource, which games are written for; a platform the host does not run does not compile.
 *
 * `Grant` is the host's half of hosting a network: what it runs for it, at most (`PUT /v1/networks/:network/hosts/:host`).
 */
import type { Grant as GrantLimits, Spec } from "@minekube/network/Instances";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Schema } from "effect";
import { MinekubeApi } from "./Api.ts";
import { Minestom, Paper, Velocity } from "./Platform.ts";

/**
 * A host: its name at the API, the platforms it runs at their versions, the schema of what its instances run, and how
 * that becomes the API's spec.
 */
/** The platforms a host runs, each at its version. */
export interface Platforms {
  readonly paper?: string;
  readonly minestom?: string;
  readonly velocity?: string;
}

/**
 * What a host's `run` becomes at the API once it takes it whole: the kind of contract and the run itself, which only
 * the host reads. Until then a server maps it to today's `Spec` (`Server`).
 */
export interface Envelope {
  readonly kind: "minecraft/v1";
  readonly run: unknown;
}

export interface Host<Run, Runs extends Platforms = Platforms> {
  readonly name: string;
  readonly runs: Runs;
  readonly run: Schema.Codec<Run, unknown>;
  readonly spec: (run: Run) => Spec | Envelope;
}

export const make = <Run, const Runs extends Platforms>(host: Host<Run, Runs>): Host<Run, Runs> => host;

/** A spec the host's schema refuses, before any call: which host, and why. */
export class Refused extends Schema.TaggedError<Refused, { readonly brand: unique symbol }>()("HostRefused", { host: Schema.String, reason: Schema.String }) {
  override get message() {
    return `${this.host} does not run this: ${this.reason}`;
  }
}

/**
 * Paper as `host` runs it, a resource: games written for it run on the host's servers. On a host that runs no Paper
 * it does not compile; `minestom` and `velocity` likewise.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares a resource from the host: no subject to pipe.
export const paper = <Run, Runs extends { readonly paper: string }>(host: Host<Run, Runs>) => Paper(`${host.name}-paper`, { version: host.runs.paper });
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares a resource from the host: no subject to pipe.
export const minestom = <Run, Runs extends { readonly minestom: string }>(host: Host<Run, Runs>) => Minestom(`${host.name}-minestom`, { version: host.runs.minestom });
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declares a resource from the host: no subject to pipe.
export const velocity = <Run, Runs extends { readonly velocity: string }>(host: Host<Run, Runs>) => Velocity(`${host.name}-velocity`, { version: host.runs.velocity });

export interface GrantProps {
  readonly network: string;
  /** The host's id at the API: the subject of its tokens. */
  readonly host: string;
  readonly limits: GrantLimits;
}

export interface GrantAttributes {
  readonly network: string;
  readonly host: string;
}

export interface Grant extends Resource<"Minekube.Grant", GrantProps, GrantAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Grant = Resource<Grant>("Minekube.Grant");

export const GrantProvider =
  Provider.effect(Grant, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    return {
      stables: ["network", "host"],
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        return news.network !== olds.network || news.host !== olds.host ? { action: "replace" as const } : undefined;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        yield* api.call((client) => client.grant.grant({ params: { network: news.network, host: news.host }, payload: news.limits }));
        return { network: news.network, host: news.host };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.grant.revoke({ params: { network: output.network, host: output.host } })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
