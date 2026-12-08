/**
 * A Cloud Games host on your own Kubernetes, `acme`: the same software as Minekube's host, an equal host in Cloud
 * Games, with your contract, your numbers and your terms. Where the cut is: the contract (what the host runs and
 * allows) is your package, made with `Host.make` (`host.ts`); `KubernetesHost` deploys the host into a cluster
 * (`@minekube/host-kubernetes`); capacity, limits and grants are yours. The networks on it write `host: AcmeHost`
 * and are typed by it, as networks on Minekube's host write `host: MinekubeHost`.
 *
 * The host joins the Minekube API the stack uses (MINEKUBE_API: Minekube's, or your own), and grants networks there.
 */
import * as Kubernetes from "@alchemy.run/kubernetes";
import { KubernetesHost } from "@minekube/host-kubernetes/alchemy";
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Config, Effect, Layer } from "effect";
import { AcmeHost } from "./host.ts";

export default Alchemy.Stack(
  "acme-hosting",
  { providers: Layer.mergeAll(Kubernetes.providers(), Minekube.providers()), state: Alchemy.localState() },
  Effect.gen(function* () {
    const kubeconfig = yield* Config.String("ACME_KUBECONFIG");
    const host = AcmeHost;
    const cloudGames = yield* KubernetesHost("CloudGames", {
      host,
      cluster: Kubernetes.KubeConfig({ path: kubeconfig }),
      // Every server in gVisor: anyone's code runs here.
      sandbox: "gvisor",
      // What every network's servers and volumes add up to at most, and one network's ceiling.
      capacity: { instances: 20, memoryMiB: 40_960, volumeMiB: 204_800 },
      limits: { instances: 4, memoryMiB: 8192, cpuMilli: 8000, storageMiB: 20_480 },
    });
    // A customer's network on it: what the host gives, as the host decides.
    yield* Minekube.Host.Grant("Customer", { network: "customer", host: host.name, limits: { maxRunning: 4, maxMemoryMiB: 8192, maxVolumeMiB: 20_480 } });
    return { host: host.name, namespace: cloudGames.namespace };
  }),
);
