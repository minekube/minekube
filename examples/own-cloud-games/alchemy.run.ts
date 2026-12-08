/**
 * Your own host in Cloud Games, `acme`: the same software as Minekube's host (`@minekube/host-kubernetes`), an equal
 * host, with your numbers and your terms. Where the cut is: the Minekube API's `Spec` is what an instance asks for
 * and the host's `Capabilities` (which platform versions and classes it serves, which it tells the API itself when it
 * connects) are what it offers, nothing else is negotiated; the limits of a network on it are its grant (`Grant`),
 * which this stack gives. The networks on it declare `Minekube.Instance` like anyone's, and the plan checks each against
 * what the host serves and the grant allows, before anything is applied.
 *
 * The host runs in your cluster (`packages/hosts/kubernetes`), joins the Minekube API this stack uses (MINEKUBE_API:
 * Minekube's, or your own) with its Kubernetes service account's token, and learns its grants from there.
 */
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Config, Effect } from "effect";

export default Alchemy.Stack(
  "acme-hosting",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // The host's id at the API: the subject of its tokens, a Kubernetes service account.
    const host = yield* Config.String("ACME_HOST").pipe(Config.withDefault("system:serviceaccount:acme-games:acme-host"));
    // A customer's network on it: what the host gives, as the host decides. An instance that runs always needs `always` in `wake`.
    yield* Minekube.Grant("Customer", {
      network: "customer",
      host,
      limits: { maxRunning: 4, maxMemoryMiB: 8192, maxVolumeMiB: 20_480, wake: ["onRoute", "manual"] },
    });
    return { host };
  }),
);
