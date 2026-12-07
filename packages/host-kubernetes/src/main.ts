/**
 * The Kubernetes host as a program, for a Deployment in the cluster it runs instances in. It reads its setup from the
 * JSON file `MINEKUBE_HOST_CONFIG` names (`HostConfig`), its pod's name and namespace from `POD_NAME` and
 * `POD_NAMESPACE`, and runs `Host.run` while it holds the Lease `cloud-games-host` in its namespace: one replica runs
 * instances, another only waits. Nothing in it names a Minekube domain: the API, the relays and the images all come
 * from the file.
 */
import { BunFileSystem, BunHttpClient, BunRuntime, BunSocket } from "@effect/platform-bun";
import { Host } from "@minekube/host";
import { Array, Config, Effect, FileSystem, Layer, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { HostConfig } from "./Config.ts";
import * as Images from "./Images.ts";
import * as Kubernetes from "./Kubernetes.ts";
import * as KubernetesHost from "./KubernetesHost.ts";
import * as Lease from "./Lease.ts";

/** The host until interrupted, while it holds its lease. */
export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* Config.String("MINEKUBE_HOST_CONFIG");
  const config = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(HostConfig))));
  const identity = yield* Config.String("POD_NAME");
  const hostNamespace = yield* Config.String("POD_NAMESPACE");
  const resolveImage = yield* Images.resolver(10 * 60_000);
  yield* Effect.logInfo(`The Kubernetes host ${identity} serves ${Array.join(config.networks, ", ") || "no network yet"} at ${config.api}`);

  const run = Effect.gen(function* () {
    const host = yield* KubernetesHost.make({
      ...config,
      hostNamespace,
      offlineNetworks: config.offlineNetworks ?? [],
      resolveImage,
    });
    return yield* Host.run(host);
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the host's connection to the API, for this host alone.
    Effect.provide(Host.layer({ api: config.api, token: Effect.provideService(Host.tokenFile(config.apiTokenFile), FileSystem.FileSystem, fs), networks: config.networks })),
  );
  return yield* run.pipe(Lease.whileLeading({ namespace: hostNamespace, name: "cloud-games-host", identity }));
});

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
