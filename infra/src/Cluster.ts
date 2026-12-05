import { BunServices } from "@effect/platform-bun";
import type { Operator } from "@minekube/network/Registry";
import { Config, Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { homedir } from "node:os";
import { join } from "node:path";

/** The minekube-prod cluster: `~/.kube/minekube-prod`, or MINEKUBE_KUBECONFIG. */
export const kubeconfig = Config.String("MINEKUBE_KUBECONFIG").pipe(Config.withDefault(join(homedir(), ".kube", "minekube-prod")));

const Discovery = Schema.Struct({ issuer: Schema.String });
const KeySet = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Json)) });

/** `kubectl get --raw <path>` against the cluster, decoded with `schema`. */
const raw = <S extends Schema.Top>(path: string, schema: S) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const text = yield* spawner.string(ChildProcess.make("kubectl", ["--kubeconfig", yield* kubeconfig, "get", "--raw", path]));
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text);
  });

/**
 * The registry's operators in a stage whose relay runs in the cluster: the cluster's service accounts `relay` and
 * `mk-admin` in `namespace`, by their projected tokens for `audience`, the registry's URL. The cluster's issuer
 * (`https://kubernetes.default.svc`) is not public, so its keys come along, read here through the Kubernetes API at
 * each deploy: a rotated signing key arrives with the next one.
 */
export const operators = Effect.fn("Cluster.operators")(function* (namespace: string, audience: string) {
  const { issuer } = yield* raw("/.well-known/openid-configuration", Discovery);
  const jwks = yield* raw("/openid/v1/jwks", KeySet);
  const operator = (role: Operator["role"], account: string): Operator => ({
    role,
    issuer,
    audience,
    subject: `system:serviceaccount:${namespace}:${account}`,
    match: "exact",
    jwks,
  });
  return [operator("relay", "relay"), operator("admin", "mk-admin")];
}, Effect.provide(BunServices.layer));
