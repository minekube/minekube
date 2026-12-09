import * as Kubernetes from "@alchemy.run/kubernetes";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import { Gvisor } from "./src/Gvisor.ts";
import * as StateStore from "./src/State.ts";

/**
 * What the minekube-prod cluster's nodes run for every stage: gVisor and its RuntimeClass (`src/Gvisor.ts`), which
 * Cloud Games' servers of staging and prod run in. One stage, `prod`, the cluster's: `bun run cluster:plan`, then
 * `bun run cluster:deploy`.
 */
export default Alchemy.Stack(
  "minekube-cluster",
  { providers: Kubernetes.providers(), state: StateStore.state },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    if (stage !== "prod") return yield* Effect.die(`No stage "${stage}": the cluster has one, prod`);
    const gvisor = yield* Gvisor();
    return { gvisor: gvisor.release, runtimeClass: gvisor.runtimeClass };
  }),
);
