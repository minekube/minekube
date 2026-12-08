/**
 * A host of managed instances, owned by an account (`Minekube.Host`, `PUT /v1/hosts/:host`): the id, whose own key (made
 * on the host and never sent anywhere but its public half) shows who it is. A host runs a network's instances where the
 * host's owner grants the network limits (`Minekube.Grant`) and the network says it uses the host (`Minekube.Access`
 * with the role `uses` for `Minekube.host(id)`).
 *
 * ```ts
 * const host = yield* Minekube.Host("CloudGames", { host: "cloud-games" });
 * // Until the host has enrolled, `host.enrollmentCode` is a code it enrolls its key with: hand it to the host (a Secret).
 * yield* Minekube.Grant("PlayOnCloudGames", { network: "play", host: host.host, limits: { maxRunning: 4, maxMemoryMiB: 8192, maxVolumeMiB: 0 } });
 * yield* Minekube.Access("PlayUses", { network: "play", role: "uses", subjects: [Minekube.host(host.host)] });
 * ```
 *
 * The resource makes the host and, while it has no key, asks for a one-time code (15 minutes, a new one replaces the old):
 * the code is a secret, in the output as `Redacted`. A host that has a key gets no code, so a deploy never replaces a key by
 * itself; to enroll it again, `mk hosts enroll` asks for a code, or replace the resource. Removing the resource deletes the
 * host: its key is gone, every network's grant of it is taken away, and the id is free.
 */
import type { AccessSubject } from "@minekube/network/Access";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Clock, Effect, Redacted, Schema } from "effect";
import { MinekubeApi } from "./Api.ts";

/** The API answered with a host that another account owns than the stack names: never taken as this stack's. */
export class HostOwnedElsewhere extends Schema.TaggedError<HostOwnedElsewhere, { readonly brand: unique symbol }>()("MinekubeHostOwnedElsewhere", {
  host: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  wanted: Schema.String,
}) {
  override get message() {
    return `The host ${this.host} belongs to ${this.owner ?? "nobody"}, not ${this.wanted}: pick another id, or have an admin of the API name its owner`;
  }
}

export interface HostProps {
  /** The host's id at the API: lowercase letters, digits and `-` `.` `_` `:`, at most 128 characters. */
  readonly host: string;
  /** Admins of the API only: `account:<uuid>` that owns the host. Without it an account owns what it makes. */
  readonly owner?: string;
}

export interface HostAttributes {
  readonly host: string;
  /** `account:<uuid>`; none for a host an operator made. */
  readonly owner?: string;
  /** Whether the host has enrolled its key. */
  readonly enrolled: boolean;
  /** The code the host enrolls its key with, while it has none: a secret, good once until `enrollmentExpiresAt`. Empty once it enrolled. */
  readonly enrollmentCode: Redacted.Redacted<string>;
  /** Unix ms until which `enrollmentCode` is good; 0 where there is none. */
  readonly enrollmentExpiresAt: number;
}

export interface Host extends Resource<"Minekube.Host", HostProps, HostAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Host = Resource<Host>("Minekube.Host");

/** The subject of a host, which a network gives the role `uses`: `host:<id>`. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a value built from a name, as a stack writes it: no subject to pipe.
export const host = (id: string): AccessSubject => `host:${id}`;

export const HostProvider =
  Provider.effect(Host, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    return {
      stables: ["host"],
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        return news.host !== olds.host ? { action: "replace" as const } : undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        const record = yield* api.call((client) => client.hosts.put({ params: { host: news.host }, payload: news.owner === undefined ? {} : { owner: news.owner } }));
        if (news.owner !== undefined && record.owner !== news.owner) return yield* HostOwnedElsewhere.make({ host: news.host, ...(record.owner === undefined ? {} : { owner: record.owner }), wanted: news.owner });
        const owner = record.owner === undefined ? {} : { owner: record.owner };
        if (record.key !== undefined) return { host: news.host, ...owner, enrolled: true, enrollmentCode: Redacted.make(""), enrollmentExpiresAt: 0 };
        // No key yet: keep the code a deploy asked for while it is good, else ask for another.
        const now = yield* Clock.currentTimeMillis;
        const kept = output !== undefined && output.enrollmentExpiresAt > now && record.enrollmentExpiresAt === output.enrollmentExpiresAt && Redacted.value(output.enrollmentCode) !== "";
        if (kept) return { host: news.host, ...owner, enrolled: false, enrollmentCode: output.enrollmentCode, enrollmentExpiresAt: output.enrollmentExpiresAt };
        const issued = yield* api.call((client) => client.hosts.enrollment({ params: { host: news.host } }));
        return { host: news.host, ...owner, enrolled: false, enrollmentCode: Redacted.make(issued.code), enrollmentExpiresAt: issued.expiresAt };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* api.call((client) => client.hosts.delete({ params: { host: output.host } })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
