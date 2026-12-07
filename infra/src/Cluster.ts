import { BunServices } from "@effect/platform-bun";
import type { Operator, TrustRule } from "@minekube/network/Registry";
import { Array, Config, ConfigProvider, Effect, Schema, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/**
 * The minekube-prod cluster: `~/.kube/minekube-prod`, or MINEKUBE_KUBECONFIG. Read from the process environment, as
 * the machine that deploys has it, not from the stage's config.
 */
export const kubeconfig = Config.String("MINEKUBE_KUBECONFIG").pipe(
  Config.orElse(() => Config.String("HOME").pipe(Config.map((home) => `${home}/.kube/minekube-prod`))),
).parse(ConfigProvider.fromEnv());

const Discovery = Schema.Struct({ issuer: Schema.String });
const KeySet = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Json)) });

/** `kubectl <args>` against the cluster, its output. */
const kubectl = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make("kubectl", ["--kubeconfig", yield* kubeconfig, ...args]));
  });

/** `kubectl get --raw <path>` against the cluster, decoded with `schema`. */
const raw = <S extends Schema.Top>(path: string, schema: S) =>
  Effect.flatMap(kubectl("get", "--raw", path), Schema.decodeEffect(Schema.fromJsonString(schema)));

/**
 * The cluster's service account token issuer (`https://kubernetes.default.svc`) and its keys. The issuer is not
 * public, so a rule trusting it carries the keys, read here through the Kubernetes API at each deploy: a rotated
 * signing key arrives with the next one.
 */
export const issuer = Effect.gen(function* () {
  const { issuer } = yield* raw("/.well-known/openid-configuration", Discovery);
  return { issuer, jwks: yield* raw("/openid/v1/jwks", KeySet) };
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time read of the cluster on its own: its entry point, with the Bun services kubectl runs on.
}).pipe(Effect.provide(BunServices.layer));

/** The rule that trusts the projected tokens of the service account `account` in `namespace`, made for `audience`. */
export const rule = Effect.fn("Cluster.rule")(function* (namespace: string, account: string, audience: string) {
  return { ...yield* issuer, audience, subject: `system:serviceaccount:${namespace}:${account}`, match: "exact" } satisfies TrustRule;
});

/**
 * The Minekube API's operators in a stage whose relay runs in the cluster: the service accounts `relay` and `mk-admin`
 * in `namespace`, and the hosts in `hosts`, by their tokens for `audience`, the API's URL.
 */
export const operators = Effect.fn("Cluster.operators")(function* (options: {
  readonly namespace: string;
  readonly audience: string;
  /** Hosts of managed instances, such as Cloud Games': a network still has to grant one before it runs anything. */
  readonly hosts: ReadonlyArray<{ readonly namespace: string; readonly account: string }>;
}) {
  const { namespace, audience } = options;
  const relay = yield* rule(namespace, "relay", audience);
  const admin = yield* rule(namespace, "mk-admin", audience);
  const login = yield* rule(namespace, "hub", audience);
  const hosts = yield* Effect.forEach(options.hosts, (host) => rule(host.namespace, host.account, audience), { concurrency: 1 });
  return [
    { role: "relay", ...relay },
    { role: "admin", ...admin },
    // The hub is the stage's login server: it vouches for the players Mojang authenticated on it.
    { role: "login", ...login },
    ...Array.map(hosts, (host) => ({ role: "host" as const, ...host })),
  ] satisfies ReadonlyArray<Operator>;
});

/** A token of the service account `account` in `namespace` for `audience`, valid for ten minutes. */
export const token = Effect.fn("Cluster.token")(function* (namespace: string, account: string, audience: string) {
  const output = yield* kubectl("create", "token", account, "-n", namespace, "--audience", audience, "--duration", "10m");
  return String.trim(output);
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time kubectl call on its own: its entry point, with the Bun services kubectl runs on.
}, Effect.provide(BunServices.layer));
