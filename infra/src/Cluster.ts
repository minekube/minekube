import { BunServices } from "@effect/platform-bun";
import type { Operator, TrustRule } from "@minekube/network/Registry";
import { Action } from "alchemy";
import { Array, Config, ConfigProvider, Effect, Option, Schedule, Schema, Stream, String } from "effect";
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

/** `kubectl <args>` against the cluster, its output, whatever it exits with. */
const kubectl = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const config = yield* kubeconfig;
    return yield* spawner.string(ChildProcess.make("kubectl", ["--kubeconfig", config, ...args]));
  });

/** `kubectl <args>` against the cluster with `input` on its stdin, its output; it fails unless kubectl exits 0. */
const kubectlWith = (input: string, ...args: ReadonlyArray<string>) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const config = yield* kubeconfig;
    const handle = yield* spawner.spawn(ChildProcess.make("kubectl", ["--kubeconfig", config, ...args], { stdin: Stream.make(new TextEncoder().encode(input)) }));
    const [output, errors, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode], { concurrency: "unbounded" });
    if (code !== 0) return yield* PolicyRefused.make({ reason: `kubectl ${Array.join(args, " ")} exited ${code}: ${String.trim(errors)}` });
    return output;
  }));

const encodeManifests = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeObjects = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(JsonObject)));
const decodeObject = Schema.decodeUnknownOption(JsonObject);
const decodeName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const TypeChecking = Schema.Struct({
  metadata: Schema.Struct({ generation: Schema.optionalKey(Schema.Int) }),
  status: Schema.optionalKey(Schema.Struct({
    observedGeneration: Schema.optionalKey(Schema.Int),
    typeChecking: Schema.optionalKey(Schema.Struct({
      expressionWarnings: Schema.optionalKey(Schema.Array(Schema.Struct({ fieldRef: Schema.String, warning: Schema.String }))),
    })),
  })),
});
/** The errors of a type-check warning (`<kind>: ERROR: <input>:line:column: ...`, then one such line for each), without where. */
const errorsOf = (warning: string) => Array.flatMapNullishOr(String.split(warning, "\n"), (line) => /ERROR: <input>:\d+:\d+: (.*)$/u.exec(line)?.[1]);
/**
 * What the API server's type-check says of the maps of quantities, which it has no CEL type for (`ResourceQuota`'s
 * `hard`, `LimitRange`'s `max`, a container's `limits` and `requests`): it reads them as undefined, though they are
 * there at admission. Any other warning fails the check.
 */
const untyped = /^undefined field '(hard|max|limits|requests)'$/u;
class PolicyRefused extends Schema.TaggedError<PolicyRefused, { readonly brand: unique symbol }>()("PolicyRefused", { reason: Schema.String }) {}

/**
 * Checks admission policies before they go live, as the cluster's API server does, so a deploy never makes one that
 * does not compile (with `failurePolicy: Fail`, it would refuse everything it matches): all `manifests` (a JSON
 * array) applied with `--dry-run=server`, which refuses CEL that does not compile; then each
 * ValidatingAdmissionPolicy made once more under `<name>-check`, with no binding, so it applies to nothing, until the
 * API server type-checked it against the kinds it matches: a warning there (`status.typeChecking`) fails the deploy.
 * The copies are deleted again. It writes to the cluster: only a deploy runs it (`PoliciesChecked`), never a plan.
 */
export const checkPolicies = Effect.fn("Cluster.checkPolicies")(function* (manifests: string) {
  const items = yield* decodeObjects(manifests);
  const list = (of: ReadonlyArray<unknown>) => encodeManifests({ apiVersion: "v1", kind: "List", items: of });
  const all = yield* list(items);
  yield* kubectlWith(all, "apply", "--dry-run=server", "-f", "-");
  const policies = Array.filter(items, (item) => item["kind"] === "ValidatingAdmissionPolicy");
  const copies = Array.map(policies, (policy) => {
    const metadata = Option.getOrElse(decodeObject(policy["metadata"]), () => ({}));
    const named = Option.getOrElse(decodeName(metadata), () => ({ name: "" }));
    return { ...policy, metadata: { ...metadata, name: `${named.name}-check` } };
  });
  const names = Array.map(copies, (copy) => `validatingadmissionpolicy/${copy.metadata.name}`);
  const checked = Effect.forEach(copies, (copy) =>
    Effect.gen(function* () {
      const read = Effect.flatMap(kubectl("get", "validatingadmissionpolicy", copy.metadata.name, "-o", "json"), Schema.decodeEffect(Schema.fromJsonString(TypeChecking)));
      const done = (policy: typeof TypeChecking.Type) => policy.status?.typeChecking !== undefined && policy.status.observedGeneration === policy.metadata.generation;
      const policy = yield* read.pipe(
        Effect.filterOrFail(done, () => PolicyRefused.make({ reason: `${copy.metadata.name} was not type-checked` })),
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
      );
      return Array.flatMap(policy.status?.typeChecking?.expressionWarnings ?? [], ({ fieldRef, warning }) =>
        Array.map(Array.filter(Array.dedupe(errorsOf(warning)), (error) => !untyped.test(error)), (error) => `${copy.metadata.name} ${fieldRef}: ${error}`));
    }), { concurrency: 1 });
  const refused = Effect.flatMap(checked, (each) => {
    const errors = Array.flatten(each);
    return errors.length === 0 ? Effect.void : PolicyRefused.make({ reason: Array.join(errors, "; ") });
  });
  const inert = yield* list(copies);
  yield* Effect.ensuring(
    Effect.andThen(kubectlWith(inert, "apply", "-f", "-"), refused),
    Effect.ignore(kubectl("delete", "--ignore-not-found", ...names)),
  );
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time check against the cluster on its own: its entry point, with the Bun services kubectl runs on.
}, Effect.provide(BunServices.layer));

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

/**
 * Checks the admission policies `manifests` (a JSON array) on the cluster as a deploy applies them, never as a plan
 * reads it (`checkPolicies` writes): run when they change. Its output, `checked`, goes on each policy's manifest,
 * so they are applied only after it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy Action: a stack calls it with its input, as a resource.
export const PoliciesChecked = Action("Minekube.PoliciesChecked", Effect.fn(function* (input: { readonly manifests: string }) {
  yield* checkPolicies(input.manifests);
  return "checked";
}));

/**
 * Whether the cluster's Cilium is set to hold pods to their `kubernetes.io/egress-bandwidth`: its ConfigMap's
 * `enable-bandwidth-manager`, which the Helm value `bandwidthManager.enabled` sets. Read only, so a plan may ask it;
 * whether the agent runs it is `bandwidthManaged`, which a deploy asks (`BandwidthChecked`).
 */
export const bandwidthConfigured = Effect.map(
  kubectl("get", "configmap", "cilium-config", "-n", "kube-system", "-o", "jsonpath={.data.enable-bandwidth-manager}"),
  (value) => String.trim(value) === "true",
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time read of the cluster on its own: its entry point, with the Bun services kubectl runs on.
).pipe(Effect.provide(BunServices.layer));

class BandwidthUnmanaged extends Schema.TaggedError<BandwidthUnmanaged, { readonly brand: unique symbol }>()("BandwidthUnmanaged", { message: Schema.String }) {}

/**
 * Fails the deploy that turns free hosting on (`freeHosting`) unless the cluster's Cilium agent runs its bandwidth
 * manager (`bandwidthManaged`): run as the deploy applies, when `freeHosting` changes, never by a plan, as it execs
 * into the agent.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy Action: a stack calls it with its input, as a resource.
export const BandwidthChecked = Action("Minekube.BandwidthChecked", Effect.fn(function* (input: { readonly freeHosting: boolean }) {
  if (!input.freeHosting) return "off";
  if (!(yield* bandwidthManaged)) {
    return yield* BandwidthUnmanaged.make({ message: "Free hosting needs the cluster's Cilium to run its bandwidth manager (EDT), which its agent does not: infra/AGENTS.md says how to turn it on" });
  }
  return "EDT";
}));

/**
 * Whether the cluster's Cilium holds pods to their `kubernetes.io/egress-bandwidth`, as its agent says it: its bandwidth
 * manager, which the Helm value `bandwidthManager.enabled` turns on, and which the agent turns off again on a node
 * that cannot run it. It execs into the agent: a deploy asks it, never a plan.
 */
export const bandwidthManaged = Effect.map(
  kubectl("exec", "-n", "kube-system", "ds/cilium", "-c", "cilium-agent", "--", "cilium-dbg", "status"),
  (status) => Array.some(String.split(status, "\n"), (line) => String.startsWith("BandwidthManager:")(String.trim(line)) && String.includes("EDT")(line)),
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time read of the cluster on its own: its entry point, with the Bun services kubectl runs on.
).pipe(Effect.provide(BunServices.layer));

/** A token of the service account `account` in `namespace` for `audience`, valid for ten minutes. */
export const token = Effect.fn("Cluster.token")(function* (namespace: string, account: string, audience: string) {
  const output = yield* kubectl("create", "token", account, "-n", namespace, "--audience", audience, "--duration", "10m");
  return String.trim(output);
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time kubectl call on its own: its entry point, with the Bun services kubectl runs on.
}, Effect.provide(BunServices.layer));
