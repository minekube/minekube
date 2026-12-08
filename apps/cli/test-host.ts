import * as Hosts from "@minekube/network/Hosts";
import { Effect, Option, Redacted, Ref } from "effect";
import { HostError } from "@minekube/host/Host";
import * as HostKeys from "@minekube/host/HostKeys";
import { type managerClient } from "./minekube-api.ts";

/**
 * A host of a test's local API, enrolled the way a host enrolls: the API's admin makes it and asks for a code, and the
 * host makes a key and shows the code. Answers a token of its key good for the longest a token lives, which a test
 * holds for all its requests and sockets (a real host signs one per request).
 */
export const enrolledHost = Effect.fn("enrolledHost")(function* (api: string, admin: Effect.Success<ReturnType<typeof managerClient>>, host: string) {
  yield* admin.hosts.put({ params: { host }, payload: {} });
  const { code } = yield* admin.hosts.enrollment({ params: { host } });
  const kept = yield* Ref.make(Option.none<Redacted.Redacted<Hosts.HostSecret>>());
  const store: HostKeys.KeyStore = {
    load: Ref.get(kept),
    save: (secret) => Ref.set(kept, Option.some(secret)),
  };
  yield* HostKeys.enroll({ host, api, code, store });
  const secret = yield* Effect.flatMap(Ref.get(kept), Option.match({ onNone: () => Effect.fail(HostError.make({ reason: "no key was kept" })), onSome: Effect.succeed }));
  const origin = new URL(api).origin;
  const sign = (lifetime: number) => Effect.map(Hosts.token({ host, origin, secret, lifetime }), Redacted.value);
  return { host, secret, token: yield* sign(Hosts.tokenLifetime), signed: sign, code };
}, Effect.orDie);

