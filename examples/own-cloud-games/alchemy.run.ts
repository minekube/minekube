/**
 * Your own host in Cloud Games, `acme`: the same software as Minekube's host (`@minekube/host-kubernetes`), an equal
 * host, with your numbers and your terms. Where the cut is: the Minekube API's `Spec` is what an instance asks for
 * and the host's `Capabilities` (which platform versions and classes it serves, which it tells the API itself when it
 * connects) are what it offers, nothing else is negotiated; the limits of a network on it are its grant (`Grant`),
 * which this stack gives. The networks on it declare `Minekube.Instance` like anyone's, and the plan checks each against
 * what the host serves and the grant allows, before anything is applied.
 *
 * The host runs in your cluster (`packages/hosts/kubernetes`), joins the Minekube API this stack uses (MINEKUBE_API:
 * Minekube's, or your own) with a key of its own, enrolled with the code `Minekube.Host` asks for, and learns its grants
 * from there. A network runs on it where both agree: you grant it (`Minekube.Grant`), and the network's owner says it uses
 * your host (`Minekube.Access` with the role `uses`, in the customer's own stack or with `mk access add uses host:<id>`).
 */
import * as Minekube from "@minekube/alchemy";
import * as Alchemy from "alchemy";
import { Config, Effect } from "effect";

export default Alchemy.Stack(
  "acme-hosting",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    // The host at the API, owned by the account this stack signs in as. Until it has enrolled, `enrollmentCode` is the secret
    // its Kubernetes Secret gets (`packages/hosts/kubernetes`): it works once, for 15 minutes.
    const id = yield* Config.String("ACME_HOST").pipe(Config.withDefault("acme-host"));
    const host = yield* Minekube.Host("AcmeHost", { host: id });
    // A customer's network on it: what the host gives, as the host decides. An instance that runs always needs `always` in `wake`.
    // `until` ends the offer: afterwards the network's instances stop and say GrantExpired.
    yield* Minekube.Grant("Customer", {
      network: "customer",
      host: host.host,
      limits: { maxRunning: 4, maxMemoryMiB: 8192, maxVolumeMiB: 20_480, wake: ["onRoute", "manual"] },
    });
    return { host: id, enrolled: host.enrolled };
  }),
);
