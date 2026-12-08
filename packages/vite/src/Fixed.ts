/**
 * The fixed instances of `vite.config.ts` (`instances`) as `mk deploy` and `mk dev` ensure them in a network, through
 * the `Instances` service: each created stopped, or left as it is, or brought to what the configuration says. A changed
 * spec replaces the instance (a new generation), refused with `Occupied` while players are on it unless `replace`; each
 * change is made only at the revision read before it (`ifRevision`), so one made meanwhile is a `Conflict`. An
 * instance no longer in the configuration stays: it is listed, never deleted.
 */
import type { NotFound } from "@minekube/network/MinekubeApi";
import type { Conflict, Development, InstanceRecord, Managed, NoHost, Occupied, OverQuota, QuotaLimit, Spec, Unsupported } from "@minekube/network/Instances";
import { ApiError, Instances } from "@minekube/network/InstancesClient";
import { Array, Effect, Option, Record, Schema } from "effect";
import { type Config, fixedInstances } from "./Config.ts";

/** What became of a fixed instance. */
export type Outcome = {
  readonly name: string;
  /** `Created` (stopped), `Unchanged`, `Updated` (labels or how it wakes), `Replaced` (a new spec, a new generation). */
  readonly change: "Created" | "Unchanged" | "Updated" | "Replaced";
  readonly record: Managed;
};

/** The API refused to bring a fixed instance to what the configuration says. */
export class NotApplied extends Schema.TaggedError<NotApplied, { readonly brand: unique symbol }>()("NotApplied", {
  instance: Schema.String,
  network: Schema.String,
  refusal: Schema.Literals(["Occupied", "NoHost", "HostingFull", "OverQuota", "Unsupported", "Conflict", "NotFound", "ApiError"]),
  reason: Schema.String,
  /** What to change in vite.config.ts so the instance fits, when the API said which limit it passes. */
  hint: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    switch (this.refusal) {
      case "Occupied":
        return `Players are on ${this.instance}, so its new spec in vite.config.ts is not applied: --replace-instances replaces it anyway, and its players are disconnected`;
      case "NoHost":
        return `${this.network} has no host for instances yet: an admin grants one (mk hosts grant --network ${this.network} <host> ...), or remove instances from vite.config.ts`;
      case "HostingFull":
        return this.reason;
      default:
        return `instances.${this.instance} in ${this.network}: ${this.reason}${this.hint === undefined ? "" : `. ${this.hint}`}`;
    }
  }
}

/** The API refused some fixed instances, each of them here; every other was ensured. */
export class InstancesNotApplied extends Schema.TaggedError<InstancesNotApplied, { readonly brand: unique symbol }>()("InstancesNotApplied", {
  refused: Schema.NonEmptyArray(NotApplied),
}) {
  override get message() {
    const [first, ...rest] = this.refused;
    return rest.length === 0 ? first.message : `${this.refused.length} fixed instances are not as vite.config.ts says: ${Array.join(Array.map(this.refused, (refused) => refused.message), "; ")}`;
  }
}

type Refusal = Conflict | Occupied | NoHost | OverQuota | Unsupported | NotFound | ApiError;

/**
 * What to change in vite.config.ts so `instance`, of `spec`, fits the network's grant where it passes `limit`: the one
 * number to lower and to what, where one number does it; or else a bigger grant, which an admin of the API gives.
 */
const fitting = (instance: string, spec: Spec, limit: QuotaLimit): string => {
  const over = limit.would - limit.most;
  const more = "or have an admin of the API grant this network more (mk hosts grant)";
  switch (limit.of) {
    case "maxVolumeMiB": {
      const volumes = Record.toEntries(spec.volumes ?? {});
      const [only] = volumes;
      if (volumes.length === 1 && only !== undefined && only[1].sizeMiB > over) {
        return `Lower instances.${instance}.volumes["${only[0]}"].sizeMiB in vite.config.ts to at most ${only[1].sizeMiB - over} MiB (this network's grant keeps ${limit.most} MiB of volumes), ${more}`;
      }
      return `Lower the sizeMiB of instances.${instance}'s volumes in vite.config.ts by ${over} MiB in all (this network's grant keeps ${limit.most} MiB of volumes), ${more}`;
    }
    case "maxMemoryMiB":
      return spec.resources.memoryMiB > over
        ? `Lower instances.${instance}.resources.memoryMiB in vite.config.ts to at most ${spec.resources.memoryMiB - over} MiB (this network's grant runs ${limit.most} MiB at once), ${more}`
        : `Stop another instance of this network first (its grant runs ${limit.most} MiB at once), ${more}`;
    case "maxRunning":
      return `Stop another instance of this network first (its grant runs ${limit.most} at once), ${more}`;
    case "maxInstances":
      return `Delete an instance of this network it no longer needs (mk instances delete <name>), ${more}`;
    default:
      // A limit a newer API has: what it is and how far over, which the reason says in words too.
      return `Ask for less of ${limit.of} (${limit.would}, where this network's grant allows ${limit.most}), ${more}`;
  }
};

const notApplied = (instance: string, network: string, spec?: Spec) => (refusal: Refusal) =>
  NotApplied.make({
    instance,
    network,
    refusal: refusal._tag === "NoHost" && refusal.full === true ? "HostingFull" : refusal._tag,
    reason: refusal.reason,
    ...(refusal._tag === "OverQuota" && refusal.limit !== undefined && spec !== undefined ? { hint: fitting(instance, spec, refusal.limit) } : {}),
  });

/** A record by the name of a fixed instance is a managed one: a joined instance has a key id, never a name. */
const managedOnly = (name: string) => (record: InstanceRecord): Effect.Effect<Managed, ApiError> =>
  record._tag === "Managed" ? Effect.succeed(record) : Effect.fail(ApiError.make({ reason: `${name} names a server that joined by itself` }));

/** An instance that code made (`Instance.define`), which a fixed instance of the same name never replaces. */
const madeByCode = (name: string, definition: string) =>
  Effect.fail(ApiError.make({
    reason: `${name} is a ${definition} that code made (Instance.define), not a fixed instance: rename instances.${name} in vite.config.ts, or delete the other with mk instances delete ${name}`,
  }));

const sameLabels = (a: Record.ReadonlyRecord<string, string>, b: Record.ReadonlyRecord<string, string>) =>
  Record.size(a) === Record.size(b) && Record.every(a, (value, key) => b[key] === value);

/**
 * Ensures the fixed instances of `config` in `network`: each that is missing created stopped, each that differs
 * changed, `replace` replacing one with players on. A refusal of one (players on it, `Occupied`, or any other) keeps
 * only that one as it is: each is among `refused`, and the others are ensured. Also names the network's managed
 * instances of no kind that the configuration leaves out, which stay as they are. With `development` (`mk dev` in its
 * local dev network) each is a development instance of that kind, in its spec.
 */
export const apply = Effect.fn("apply")(function* (config: Config, network: string, options: { readonly replace: boolean; readonly development?: Development }) {
  const instances = yield* Instances;
  const { development } = options;
  const wanted = Array.map(fixedInstances(config), (fixed) =>
    development === undefined ? fixed : { ...fixed, request: { ...fixed.request, spec: { ...fixed.request.spec, development } } });
  const existing = yield* Effect.mapError(instances.list(), notApplied("*", network));
  const managed = Array.flatMap(existing.instances, (record) => (record._tag === "Managed" ? [record] : []));
  const outcomes = yield* Effect.forEach(wanted, ({ name, request }) =>
    Effect.gen(function* () {
      const seen = Array.findFirst(managed, (record) => record.name === name);
      const existed = Option.isSome(seen);
      const labels = request.labels ?? {};
      const wake = request.wake ?? "onRoute";
      // Ensure answers it as it is when its spec is the same, and refuses another spec (Conflict): that is a replace.
      const replaced = Effect.gen(function* () {
        // Made since the list was read, it is read now. Each change compares the revision it read: another change of
        // the instance meanwhile is a Conflict, not lost.
        const current = Option.isSome(seen) ? seen.value : yield* Effect.flatMap(instances.get(name), managedOnly(name));
        if (current.spec.definition !== undefined) return yield* madeByCode(name, current.spec.definition);
        const record = yield* instances.set(name, { spec: request.spec, labels, wake, ifRevision: current.revision, ...(options.replace ? { force: true } : {}) });
        return { name, change: "Replaced", record } satisfies Outcome;
      });
      const ensured = yield* instances.ensure(name, request).pipe(
        Effect.map((record): Outcome => ({ name, change: existed ? "Unchanged" : "Created", record })),
        Effect.catchTag("Conflict", () => replaced),
      );
      if (ensured.change !== "Unchanged" || (sameLabels(ensured.record.labels, labels) && ensured.record.wake === wake)) return ensured;
      const updated = yield* instances.set(name, { labels, wake, ifRevision: ensured.record.revision });
      return { name, change: "Updated", record: updated } satisfies Outcome;
    }).pipe(
      Effect.mapError(notApplied(name, network, request.spec)),
      Effect.result,
    ), { concurrency: 1 });
  const named = new Set(Array.map(wanted, ({ name }) => name));
  const unlisted = Array.filter(managed, (record) => !named.has(record.name) && record.spec.definition === undefined);
  return { outcomes: Array.getSuccesses(outcomes), refused: Array.getFailures(outcomes), unlisted: Array.map(unlisted, (record) => record.name) };
});
