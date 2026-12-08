/**
 * Minekube's Cloud Games host, as a stack names it: `host: MinekubeHost` on a server, typed by this contract. A server
 * past it does not compile or fails the plan, and the API and the host check again.
 *
 * Cloud Games is the general hosting system (the API's hosts, grants and instances, and the host software); any host
 * joins it, and each host publishes its contract as a package like this one, made with `Host.make`. This is the one
 * for the host Minekube runs on its Kubernetes (`@minekube/host-kubernetes`), named `cloud-games` at Minekube's API;
 * a self-hoster writes theirs the same way (`examples/own-cloud-games`). What the host gives a network (a free share,
 * sleep, lapse) is its grants, not this contract.
 *
 * The versions are what the host's images carry (`apps/runtimes/paper/versions.json`,
 * `apps/runtimes/minestom/versions.json`); in the end the host serves its contract at the API and this package only
 * reads it.
 */
import * as Minekube from "@minekube/alchemy";
import { Schema } from "effect";

export const MinekubeHost = Minekube.Host.make({
  name: "cloud-games",
  runs: { paper: "26.3", minestom: "2026.12.07a-26.3" },
  run: Schema.Struct({
    platform: Schema.Literals(["paper", "minestom"]),
    version: Schema.String,
    memoryMiB: Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 3072 })),
    // The JVM's system properties a server may set: these, nothing else.
    jvm: Schema.optional(Schema.Struct({
      "minestom.entity-view-distance": Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 12 }))),
      "minestom.accept-transfers": Schema.optional(Schema.Boolean),
    })),
    // Mojang checks every player: what login codes rely on. Off only for networks a stage tests with bots.
    onlineMode: Schema.optional(Schema.Boolean),
    // Runs always and starts again after a crash: only with a grant that allows it.
    always: Schema.optional(Schema.Boolean),
  }),
  spec: (run) => ({ kind: "minecraft/v1", run }),
});
