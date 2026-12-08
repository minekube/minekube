/**
 * The host's own key (`@minekube/host` `HostKeys`), kept in a Secret of its namespace: the pod holds nothing else of its
 * identity, and a replica that takes over the lease reads the same key. Only the pod holding the lease writes it, once,
 * when it enrolls (or rotates).
 */
import { HostError, HostKeys } from "@minekube/host";
import { Effect, Option, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { Kubernetes, type KubeError, Metadata } from "./Kubernetes.ts";

/** The Secret's key of the host's key file. */
export const keyField = "key.json";

const Secret = Schema.Struct({ metadata: Metadata, data: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });
const decodeSecret = Schema.decodeUnknownOption(Secret);

const failed = (error: KubeError) => HostError.make({ reason: `The host's key Secret: ${error.message}` });

/** A `KeyStore` in the Secret `name` of `namespace`: made on the first save, replaced by each. */
export const secretStore = (options: { readonly namespace: string; readonly name: string }): Effect.Effect<HostKeys.KeyStore, never, Kubernetes> =>
  Effect.gen(function* () {
    const kube = yield* Kubernetes;
    return {
      load: Effect.gen(function* () {
        const found = yield* kube.get("Secret", options.namespace, options.name).pipe(Effect.mapError(failed));
        const text = Option.flatMap(Option.flatMap(found, decodeSecret), (secret) => Option.fromUndefinedOr(secret.data?.[keyField]));
        if (Option.isNone(text)) return Option.none();
        const decoded = Base64.decodeString(text.value);
        if (decoded._tag === "Failure") return yield* HostError.make({ reason: "The host's key Secret holds a key that is not base64" });
        const secret = yield* HostKeys.secretText.decode(decoded.success);
        return Option.some(secret);
      }),
      save: (secret) =>
        Effect.gen(function* () {
          const text = yield* HostKeys.secretText.encode(secret);
          yield* kube.apply({
            apiVersion: "v1",
            kind: "Secret",
            metadata: { name: options.name, namespace: options.namespace },
            type: "Opaque",
            data: { [keyField]: Base64.encode(text) },
          }).pipe(Effect.mapError(failed));
        }),
    } satisfies HostKeys.KeyStore;
  });
