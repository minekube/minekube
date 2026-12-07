/**
 * What a pod of an instance says about it, as an observation for the Minekube API: pure, from the pod as the API
 * server has it and the time now.
 */
import type { FailReason, Observed } from "@minekube/network/Instances";
import { Array, DateTime, Option, Schema } from "effect";
import { Metadata } from "./Kubernetes.ts";
import { labels } from "./Objects.ts";

const State = Schema.Struct({
  waiting: Schema.optionalKey(Schema.Struct({ reason: Schema.optionalKey(Schema.String) })),
  running: Schema.optionalKey(Schema.Unknown),
  terminated: Schema.optionalKey(Schema.Struct({ reason: Schema.optionalKey(Schema.String) })),
});
const ContainerStatus = Schema.Struct({ name: Schema.String, state: Schema.optionalKey(State) });

/** A pod, as much of it as the host reads. */
export const Pod = Schema.Struct({
  metadata: Metadata,
  status: Schema.optionalKey(Schema.Struct({
    phase: Schema.optionalKey(Schema.String),
    /** Why a pod failed as a whole, such as `Evicted`. */
    reason: Schema.optionalKey(Schema.String),
    conditions: Schema.optionalKey(Schema.Array(Schema.Struct({
      type: Schema.String,
      status: Schema.String,
      reason: Schema.optionalKey(Schema.String),
      lastTransitionTime: Schema.optionalKey(Schema.String),
    }))),
    containerStatuses: Schema.optionalKey(Schema.Array(ContainerStatus)),
    initContainerStatuses: Schema.optionalKey(Schema.Array(ContainerStatus)),
  })),
});
export type Pod = typeof Pod.Type;

/** How long a pod may wait for a node before its instance failed (`Unschedulable`). */
export const unschedulableAfter = 2 * 60_000;

/** Reasons a container waits with that mean its image cannot be had. */
const imageFailures = ["ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull"];
/** Reasons a container waits with that mean it cannot be made from what the pod says: it never starts. */
const createFailures = ["CreateContainerConfigError", "CreateContainerError"];

/** The instance a pod is of: its network, name and generation, from the labels the host gave its StatefulSet. */
export const instanceOf = (pod: Pod) => {
  const podLabels = pod.metadata.labels ?? {};
  const network = podLabels[labels.network];
  const name = podLabels[labels.name];
  const generation = Number.parseInt(podLabels[labels.generation] ?? "", 10);
  if (network === undefined || name === undefined || !Number.isInteger(generation)) return Option.none();
  return Option.some({ network, name, generation });
};

const millisOf = (time: string | undefined) =>
  Option.map(Option.flatMap(Option.fromUndefinedOr(time), DateTime.make), DateTime.toEpochMillis);

/**
 * What a pod says of its instance at `now`: `Starting` while it is scheduled, pulled and started, `Running` once the
 * server's container runs, `Failed` for a crash loop or a container that cannot be made (`CrashLoop`), an image it
 * cannot get (`Unsupported`), no node for two minutes or an eviction for want of the node's resources
 * (`Unschedulable`). Nothing for a pod being deleted: the host observes the instance stopped or gone
 * once its pod is gone.
 */
export const observationAt = (now: number) => (pod: Pod): Option.Option<{ readonly network: string; readonly observed: Observed }> =>
  Option.flatMap(instanceOf(pod), ({ network, name, generation }) => {
    if (pod.metadata.deletionTimestamp !== undefined) return Option.none();
    const status = pod.status ?? {};
    const observed = (state: Observed["state"], reason?: FailReason) => Option.some({ network, observed: { name, generation, state, ...(reason === undefined ? {} : { reason }) } });
    const containers = [...(status.initContainerStatuses ?? []), ...(status.containerStatuses ?? [])];
    const waiting = Array.flatMapNullishOr(containers, (container) => container.state?.waiting?.reason);
    if (status.reason === "Evicted") return observed("Failed", "Unschedulable");
    if (Array.contains(waiting, "CrashLoopBackOff") || Array.some(waiting, (reason) => Array.contains(createFailures, reason))) return observed("Failed", "CrashLoop");
    if (Array.some(waiting, (reason) => Array.contains(imageFailures, reason))) return observed("Failed", "Unsupported");
    const unscheduled = Array.findFirst(status.conditions ?? [], (condition) => condition.type === "PodScheduled" && condition.status === "False" && condition.reason === "Unschedulable");
    if (Option.isSome(unscheduled)) {
      const since = millisOf(unscheduled.value.lastTransitionTime);
      if (Option.isSome(since) && now - since.value >= unschedulableAfter) return observed("Failed", "Unschedulable");
      return observed("Starting");
    }
    const server = Array.findFirst(status.containerStatuses ?? [], (container) => container.name === "server");
    if (status.phase === "Running" && Option.isSome(server) && server.value.state?.running !== undefined) return observed("Running");
    return observed("Starting");
  });
