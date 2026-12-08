/** The host's key in a Secret of its namespace: nothing before it enrolls, then the key, replaced whole by a new one. */
import * as Hosts from "@minekube/network/Hosts";
import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { secretStore } from "../src/HostKey.ts";
import * as Kubernetes from "../src/Kubernetes.ts";
import { type FakeKubernetes, fakeKubernetes, field } from "./FakeKubernetes.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Signature.Signature | Kubernetes.Kubernetes | FakeServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fake = yield* fakeKubernetes;
    const kube = Kubernetes.layer({ server: fake.url, token: Effect.succeed(Redacted.make("test-token")) });
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point: the API server is the test's own.
    return yield* effect.pipe(Effect.provideService(Fake, fake), Effect.provide(kube));
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([FetchHttpClient.layer, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))]),
  ));

class Fake extends Context.Service<Fake, FakeKubernetes>()("@minekube/host-kubernetes/test/HostKey.test/Fake") {}
type FakeServices = Fake;

describe("the host's key Secret", () => {
  test("holds no key until the host enrolls, then the key it made, and a new key replaces it whole", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const store = yield* secretStore({ namespace: "cloud-games-test", name: "cloud-games-host-key" });
      const none = yield* store.load;
      expect(Option.isNone(none)).toBe(true);
      const first = yield* Hosts.generateKey;
      yield* store.save(first.secret);
      const path = "/api/v1/namespaces/cloud-games-test/secrets/cloud-games-host-key";
      const kept = fake.at(path);
      expect(typeof field(kept, "data", "key.json")).toBe("string");
      const loaded = yield* store.load;
      expect(Option.isSome(loaded) && Hosts.publicOf(Redacted.value(loaded.value))).toEqual(first.publicKey);
      const second = yield* Hosts.generateKey;
      yield* store.save(second.secret);
      const again = yield* store.load;
      expect(Option.isSome(again) && Hosts.publicOf(Redacted.value(again.value))).toEqual(second.publicKey);
    })));

  test("is an error that says what to do for a Secret that holds no readable key, never a new key made quietly", () =>
    run(Effect.gen(function* () {
      const fake = yield* Fake;
      const store = yield* secretStore({ namespace: "cloud-games-test", name: "cloud-games-host-key" });
      fake.put("/api/v1/namespaces/cloud-games-test/secrets/cloud-games-host-key", {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: "cloud-games-host-key", namespace: "cloud-games-test" },
        data: { "key.json": "bm90IGEga2V5" },
      });
      const failure = yield* Effect.flip(store.load);
      expect(failure.reason).toContain("enroll the host again");
    })));
});
