/**
 * Leader election with a `coordination.k8s.io` Lease, as client-go does it: one holder at a time, which renews the
 * lease well within its duration; another takes it over only once it saw the lease unchanged for a whole duration, by
 * its own clock, so clocks that differ between nodes do not matter. Writes compare and set by `resourceVersion`.
 */
import { Clock, DateTime, Duration, Effect, Option, Schema, String } from "effect";
import { KubeError, Kubernetes, type Manifest, Metadata } from "./Kubernetes.ts";

/** The lease went to another holder, or could not be renewed in time: whatever ran under it must stop. */
export class LeaseLost extends Schema.TaggedError<LeaseLost, { readonly brand: unique symbol }>()("LeaseLost", { lease: Schema.String, reason: Schema.String }) {
  override get message() {
    return `Lost the lease ${this.lease}: ${this.reason}`;
  }
}

const Lease = Schema.Struct({
  metadata: Metadata,
  spec: Schema.optionalKey(Schema.Struct({
    holderIdentity: Schema.optionalKey(Schema.NullOr(Schema.String)),
    leaseDurationSeconds: Schema.optionalKey(Schema.Int),
    acquireTime: Schema.optionalKey(Schema.NullOr(Schema.String)),
    leaseTransitions: Schema.optionalKey(Schema.Int),
  })),
});
type Lease = typeof Lease.Type;
const decodeLease = Schema.decodeUnknownEffect(Lease);

export interface LeaseOptions {
  readonly namespace: string;
  readonly name: string;
  /** Who holds it: the pod's name. */
  readonly identity: string;
  /** How long a lease lasts without a renewal. Default 30 s. */
  readonly duration?: Duration.Input;
  /** How often the holder renews it. Default 5 s. */
  readonly renewEvery?: Duration.Input;
  /** How often one that waits for it looks again. Default 5 s. */
  readonly retryEvery?: Duration.Input;
}

/** A MicroTime as the API writes it: RFC 3339 with six digits of the second. */
export const microTime = (millis: number) => String.replace(/\.(\d{3})Z$/u, ".$1000Z")(DateTime.formatIso(DateTime.makeUnsafe(millis)));

/**
 * Runs `effect` while this process holds the lease: waits for it first, renews it meanwhile, and gives it up when
 * `effect` ends. Fails with `LeaseLost`, interrupting `effect`, when another took it or it could not be renewed for
 * most of a duration.
 */
export const whileLeading = (options: LeaseOptions) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | LeaseLost | KubeError, R | Kubernetes> =>
  Effect.gen(function* () {
    const kube = yield* Kubernetes;
    const duration = Duration.toMillis(Duration.fromInputUnsafe(options.duration ?? "30 seconds"));
    const renewEvery = Duration.fromInputUnsafe(options.renewEvery ?? "5 seconds");
    // A request that hangs counts as failed well within a duration (under 4 s of the default 30): the holder stops
    // before another may take over.
    const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.timeoutOption(effect, Duration.millis(duration / 8));
    const retryEvery = Duration.fromInputUnsafe(options.retryEvery ?? "5 seconds");
    const lease = `${options.namespace}/${options.name}`;

    const manifest = (resourceVersion: string | undefined, spec: Record<string, unknown>): Manifest => ({
      apiVersion: "coordination.k8s.io/v1",
      kind: "Lease",
      metadata: { name: options.name, namespace: options.namespace, ...(resourceVersion === undefined ? {} : { resourceVersion }) },
      spec,
    });
    const read = Effect.flatMap(kube.get("Lease", options.namespace, options.name), (found) =>
      Option.match(found, {
        onNone: () => Effect.succeedNone,
        onSome: (json) => decodeLease(json).pipe(Effect.mapError((error) => KubeError.make({ status: 200, reason: "Unreadable", detail: `${lease}: ${error.message}` })), Effect.asSome),
      }));
    const conflict = (error: KubeError) => error.status === 409 || error.status === 422;

    // The lease as last seen, and when this process first saw it so, by its own clock.
    let seen: { readonly resourceVersion: string | undefined; readonly at: number } = { resourceVersion: undefined, at: 0 };

    /**
     * Takes the lease if it is free, expired or this process's own: its resourceVersion then, and the time before it
     * was written, which the holder counts its half duration from.
     */
    const tryAcquire = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* read;
      const time = microTime(now);
      const ours = { holderIdentity: options.identity, leaseDurationSeconds: Math.ceil(duration / 1000), renewTime: time };
      if (Option.isNone(current)) {
        const created = yield* kube.create(manifest(undefined, { ...ours, acquireTime: time, leaseTransitions: 0 }));
        if (!created) return Option.none();
        const made = yield* read;
        return Option.map(Option.flatMap(made, (value) => Option.fromUndefinedOr(value.metadata.resourceVersion)), (resourceVersion) => ({ resourceVersion, at: now }));
      }
      const { metadata, spec } = current.value;
      if (metadata.resourceVersion !== seen.resourceVersion) seen = { resourceVersion: metadata.resourceVersion, at: now };
      const holder = spec?.holderIdentity ?? "";
      const expired = now - seen.at >= (spec?.leaseDurationSeconds ?? 0) * 1000;
      if (holder !== "" && holder !== options.identity && !expired) return Option.none();
      const transitions = (spec?.leaseTransitions ?? 0) + (holder === options.identity ? 0 : 1);
      const taken = manifest(metadata.resourceVersion, {
        ...ours,
        acquireTime: holder === options.identity ? spec?.acquireTime ?? time : time,
        leaseTransitions: transitions,
      });
      const written = yield* kube.replace(taken).pipe(Effect.asSome, Effect.catchIf(conflict, () => Effect.succeedNone));
      if (Option.isNone(written)) return Option.none();
      const decoded = yield* Effect.option(decodeLease(written.value));
      return Option.map(decoded, (value) => ({ resourceVersion: value.metadata.resourceVersion ?? "", at: now }));
    });

    let resourceVersion = "";
    let renewed = 0;
    while (true) {
      // Bounded as a renewal is: an answer that comes late leaves too little of the half duration to hold it by.
      const attempt = yield* Effect.result(Effect.map(within(tryAcquire), Option.flatten));
      if (attempt._tag === "Failure") yield* Effect.logWarning(`The lease ${lease} could not be read: ${attempt.failure.message}`);
      else if (Option.isSome(attempt.success)) {
        resourceVersion = attempt.success.value.resourceVersion;
        renewed = attempt.success.value.at;
        break;
      }
      yield* Effect.sleep(retryEvery);
    }
    yield* Effect.logInfo(`Holding the lease ${lease} as ${options.identity}`);

    /**
     * Renews the lease until it is lost: by another holder, or by not renewing it for half its duration, which a
     * waiting replica only takes over after a whole one. Every request is bounded, so the check never waits on one.
     */
    const renew = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(renewEvery);
        const now = yield* Clock.currentTimeMillis;
        const renewal = manifest(resourceVersion, { holderIdentity: options.identity, leaseDurationSeconds: Math.ceil(duration / 1000), renewTime: microTime(now) });
        const answer = yield* Effect.result(within(kube.replace(renewal)));
        if (answer._tag === "Success" && Option.isSome(answer.success)) {
          const decoded = yield* Effect.option(decodeLease(answer.success.value));
          resourceVersion = Option.match(decoded, { onNone: () => resourceVersion, onSome: (value) => value.metadata.resourceVersion ?? resourceVersion });
          renewed = now;
          continue;
        }
        const why = answer._tag === "Failure" ? answer.failure.message : "no answer in time";
        const current = yield* Effect.option(within(read));
        const seen = Option.flatten(Option.flatten(current));
        const holder = Option.flatMap(seen, (value) => Option.fromNullishOr(value.spec?.holderIdentity));
        if (Option.isSome(holder) && holder.value !== options.identity) return yield* LeaseLost.make({ lease, reason: `${holder.value} holds it` });
        Option.map(seen, (value) => {
          resourceVersion = value.metadata.resourceVersion ?? resourceVersion;
        });
        const after = yield* Clock.currentTimeMillis;
        if (after - renewed > duration / 2) return yield* LeaseLost.make({ lease, reason: `not renewed for ${after - renewed} ms: ${why}` });
        yield* Effect.logWarning(`Renewing the lease ${lease} failed: ${why}`);
      }
    });

    /** Gives the lease up, so the next holder need not wait for it to expire. */
    const release = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* within(kube.replace(manifest(resourceVersion, { holderIdentity: "", leaseDurationSeconds: 1, renewTime: microTime(now) })));
      yield* Effect.logInfo(`Gave up the lease ${lease}`);
    }).pipe(Effect.ignore);

    /**
     * Stops what runs under the lease at the latest half a duration after the last renewal, whatever it or the renewal
     * waits on: a waiting replica takes the lease only once it saw it unchanged for a whole duration.
     */
    const watchdog = Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const deadline = renewed + duration / 2;
        if (now >= deadline) return yield* LeaseLost.make({ lease, reason: `not renewed for ${now - renewed} ms` });
        yield* Effect.sleep(Duration.millis(deadline - now));
      }
    });

    return yield* Effect.raceFirst(effect, Effect.raceFirst(Effect.flatMap(renew, () => Effect.never), watchdog)).pipe(Effect.ensuring(release));
  });
