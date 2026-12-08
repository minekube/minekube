/**
 * The Kubernetes host as a program, for a Deployment in the cluster it runs instances in. It reads its setup from the
 * JSON file `MINEKUBE_HOST_CONFIG` names (`HostConfig`), its pod's name and namespace from `POD_NAME` and
 * `POD_NAMESPACE`, and runs `Host.run` while it holds the Lease `cloud-games-host` in its namespace: one replica runs
 * instances, another only waits. It serves the networks that grant it, as the API says them live (`Host.grants`),
 * each within its grant, all of them within its capacity. Its readiness is `GET /readyz` on `statusPort`. Nothing in it
 * names a Minekube domain: the API, the relays and the images all come from the file.
 */
import { BunFileSystem, BunHttpClient, BunRuntime, BunSocket } from "@effect/platform-bun";
import { Host, HostError, HostKeys } from "@minekube/host";
import { type Grant, sameGrant } from "@minekube/network/Instances";
import { Array, Config, Duration, Effect, FileSystem, Layer, Option, Queue, type Redacted, Schema, Stream, String, SubscriptionRef } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { HostConfig, statusPort } from "./Config.ts";
import { secretStore } from "./HostKey.ts";
import * as Images from "./Images.ts";
import * as Kubernetes from "./Kubernetes.ts";
import * as KubernetesHost from "./KubernetesHost.ts";
import * as Lease from "./Lease.ts";

/**
 * The host as `config` sets it up, in the namespace `hostNamespace`, with the token `token`, until interrupted: one
 * long-poll of the networks that grant it (`Host.grants`), which says the host's capacity with each read, tells both
 * which networks it serves and each one's grant. A changed grant applies the network's ceiling again and reconciles its
 * instances. `status` hears how the API answered each read. It fails if the long-poll ever ends.
 */
export const serve = ({ config, ...options }: {
  readonly config: HostConfig;
  readonly hostNamespace: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, HostError>;
  readonly resolveImage: KubernetesHost.KubernetesHostOptions["resolveImage"];
  readonly status?: (status: Host.GrantsStatus) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    // None until the API first answered: no network is served, and none is taken for revoked, before then.
    const granted = yield* SubscriptionRef.make(Option.none<ReadonlyMap<string, { readonly grant: Grant; readonly free: boolean }>>());
    const grantedOf = (network: string) => Effect.map(SubscriptionRef.get(granted), Option.flatMap((grants) => Option.fromUndefinedOr(grants.get(network))));
    const resync = yield* Queue.unbounded<string>();
    const host = yield* KubernetesHost.make({
      ...config,
      hostNamespace: options.hostNamespace,
      offlineNetworks: config.offlineNetworks ?? [],
      resolveImage: options.resolveImage,
      grantOf: (network) => Effect.map(grantedOf(network), Option.map(({ grant }) => grant)),
      freeOf: (network) => Effect.map(grantedOf(network), (found) => Option.isSome(found) && found.value.free),
      granted: Effect.map(SubscriptionRef.get(granted), Option.map((grants) => ({ size: grants.size, get: (network: string) => grants.get(network)?.grant }))),
      revokedKept: Duration.days(config.revokedKeptDays),
    });
    // What admins' and free grants may add up to, less what revoked networks keep here, read anew for each read.
    const capacity = Effect.map(host.keptVolumeMiB, (kept) => KubernetesHost.reportedCapacity(config.capacity, kept));
    const following = Stream.runForEach(Host.grants({ api: config.api, token: options.token, capacity, ...(options.status === undefined ? {} : { status: options.status }) }), (networks) =>
      Effect.gen(function* () {
        const next: ReadonlyMap<string, { readonly grant: Grant; readonly free: boolean }> = new Map(Array.map(networks, ({ network, grant, free }) => [network, { grant, free: free === true }] as const));
        const before = yield* SubscriptionRef.getAndSet(granted, Option.some(next));
        yield* Effect.logInfo(`The host serves ${Array.join(Array.map(networks, ({ network }) => network), ", ") || "no network"} at ${config.api}`);
        if (Option.isNone(before)) return;
        for (const [network, grant] of next) {
          const was = before.value.get(network);
          if (was === undefined || sameGrant(was.grant, grant.grant)) continue;
          yield* host.regrant(network).pipe(Effect.catch((error) => Effect.logWarning(`The new grant of ${network} waits for its next start: ${error.message}`)));
          yield* Queue.offer(resync, network);
        }
      }));
    const networks = SubscriptionRef.changes(granted).pipe(Stream.filter(Option.isSome), Stream.map((grants) => Array.fromIterable(grants.value.keys())));
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host's connection to the API, for this host alone.
    const running = Host.run(host).pipe(Effect.provide(Host.layer({ api: config.api, token: options.token, networks, resync: Stream.fromQueue(resync) })));
    // The long-poll never ends: should it, as by a defect, the host stops rather than serve a set that no longer moves.
    return yield* Effect.raceFirst(running, Effect.andThen(following, Effect.die("The networks that grant the host are no longer followed")));
  }).pipe(Effect.scoped);

/** The host until interrupted, while it holds its lease. */
export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* Config.String("MINEKUBE_HOST_CONFIG");
  const config = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(HostConfig))));
  const identity = yield* Config.String("POD_NAME");
  const hostNamespace = yield* Config.String("POD_NAMESPACE");
  const resolveImage = yield* Images.resolver(10 * 60_000);
  yield* Effect.logInfo(`The Kubernetes host ${identity} serves the networks that grant it at ${config.api}`);
  // Its readiness: a key the API refuses makes the pod not ready, which kubectl and a rollout show.
  const health: { refused: string | undefined } = { refused: undefined };
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: statusPort,
        fetch: () => (health.refused === undefined ? new Response("ok\n") : new Response(`${health.refused}\n`, { status: 503 })),
      })
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  const status = (answer: Host.GrantsStatus) => Effect.sync(() => void (health.refused = answer._tag === "Refused" ? answer.reason : undefined));
  // Only the pod that holds the lease enrolls: its key is in a Secret, which the next one to lead reads.
  const leading = Effect.gen(function* () {
    const store = yield* secretStore({ namespace: hostNamespace, name: config.keySecret });
    const code = Effect.gen(function* () {
      if (config.enrollmentFile === undefined || !(yield* fs.exists(config.enrollmentFile))) return Option.none<string>();
      const text = yield* fs.readFileString(config.enrollmentFile);
      return String.isNonEmpty(String.trim(text)) ? Option.some(String.trim(text)) : Option.none<string>();
    }).pipe(Effect.mapError((error) => HostError.make({ reason: `The enrollment code: ${error.message}` })));
    const credentials = yield* HostKeys.ensure({ host: config.host, api: config.api, store, code });
    yield* Effect.logInfo(`${config.host} is enrolled at ${config.api}`);
    return yield* serve({ config, hostNamespace, token: credentials.token, resolveImage, status });
  });
  return yield* leading.pipe(Lease.whileLeading({ namespace: hostNamespace, name: "cloud-games-host", identity }));
}).pipe(Effect.scoped);

const layers = Kubernetes.inCluster.pipe(
  Layer.provideMerge(Layer.mergeAll(
    BunHttpClient.layer,
    BunFileSystem.layer,
    BunSocket.layerWebSocketConstructor,
    Digest.layerWebCrypto,
    Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
  )),
);

if (import.meta.main) program.pipe(Effect.provide(layers), BunRuntime.runMain);
