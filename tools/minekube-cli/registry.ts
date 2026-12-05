import { Claimed, Instances } from "@minekube/network/Registry";
import { Config, Console, Data, Effect, FileSystem, Path, Redacted, Schedule, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { checkout, home } from "./installation.ts";

/** Where the registry from `apps/registry` runs locally (`mk registry`). */
export const defaultRegistry = "http://localhost:4776";

/**
 * The tokens of the local registry, unless MINEKUBE_RELAY_TOKEN and MINEKUBE_DEV_TOKEN say otherwise. Only
 * for the registry in workerd on this machine; a deployed one gets its own.
 */
export const relayToken = Config.Redacted("MINEKUBE_RELAY_TOKEN").pipe(Config.withDefault(Redacted.make("dev-relay-token")));
const devToken = Config.Redacted("MINEKUBE_DEV_TOKEN").pipe(Config.withDefault(Redacted.make("dev-token")));

class RegistryRefused extends Data.TaggedError("RegistryRefused")<{ readonly status: number; readonly reason: string }> {
  override get message() {
    return `The registry refused (${this.status}): ${this.reason}`;
  }
}

const registryFlag = Flag.String("registry").pipe(
  Flag.withFallbackConfig(Config.String("MINEKUBE_REGISTRY")),
  Flag.withDefault(defaultRegistry),
  Flag.withDescription("The registry's URL; or MINEKUBE_REGISTRY."),
);

const networkFlag = Flag.String("network").pipe(Flag.withDescription("The network's name, as in <network>.minekube.net."));

/** Sends `request` with the dev token; the body as `decode` reads it, or why the registry refused. */
const send = <A>(request: HttpClientRequest.HttpClientRequest, decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>) =>
  Effect.gen(function* () {
    const token = yield* devToken;
    const response = yield* (yield* HttpClient.HttpClient).execute(HttpClientRequest.bearerToken(request, Redacted.value(token)));
    if (response.status >= 300) return yield* new RegistryRefused({ status: response.status, reason: yield* response.text });
    return yield* decode(response);
  });

export const claimCommand = Command.make("claim", {
  code: Argument.String("code").pipe(Argument.withDescription("The code the instance logs while it belongs to no network.")),
  network: networkFlag,
  registry: registryFlag,
}, ({ code, network, registry }) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.post(`${registry}/v1/claims`).pipe(HttpClientRequest.bodyJsonUnsafe({ code: code.toUpperCase(), network }));
    const claimed = yield* send(request, HttpClientResponse.schemaBodyJson(Claimed));
    yield* Console.log(`${claimed.id} is in ${claimed.network} now`);
  })
).pipe(Command.withDescription("Add a new instance to a network with the code it logs. With MINEKUBE_DEV_TOKEN, by default the local registry's."));

export const instancesCommand = Command.make("instances", {
  network: networkFlag,
  selector: Flag.String("selector").pipe(
    Flag.withAlias("l"),
    Flag.optional,
    Flag.withDescription("A label selector, as kubectl's -l: stage=lobby,region in (eu,us)."),
  ),
  registry: registryFlag,
}, ({ network, selector, registry }) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get(`${registry}/v1/instances`).pipe(
      HttpClientRequest.setUrlParams({ network, ...(selector._tag === "Some" ? { selector: selector.value } : {}) }),
    );
    const instances = yield* send(request, HttpClientResponse.schemaBodyJson(Instances));
    if (instances.length === 0) return yield* Console.log(`No instances in ${network}${selector._tag === "Some" ? ` match ${selector.value}` : ""}`);
    for (const instance of instances) {
      const load = `${instance.load.players}/${instance.load.maxPlayers === 0 ? "-" : instance.load.maxPlayers}`;
      const labels = Object.entries(instance.labels).map(([key, value]) => `${key}=${value}`).sort().join(",");
      yield* Console.log(`${instance.id.slice(0, 12)}  ${instance.online ? "online " : "offline"}  ${load.padEnd(7)}  ${labels}`);
    }
  })
).pipe(Command.withDescription("List a network's instances, with their labels, players and whether they are online. With MINEKUBE_DEV_TOKEN, by default the local registry's."));

/** Puts the key `id` into `network` without a code, as only the holder of the dev token may. */
export const admit = Effect.fn("admit")(function* (registry: string, id: string, network: string) {
  const request = HttpClientRequest.post(`${registry}/v1/admissions`).pipe(HttpClientRequest.bodyJsonUnsafe({ id, network }));
  return yield* send(request, HttpClientResponse.schemaBodyJson(Claimed));
});

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
// An Ed25519 private key in PKCS #8 is this prefix and the 32-byte seed the connector keeps (hex).
const pkcs8Prefix = "302e020100300506032b657004220420";

/**
 * The instance id (the public key, hex) for the connector key at `file`, made the way the connector makes it
 * when there is none, so it can be admitted before its instance first starts.
 */
export const instanceId = Effect.fn("instanceId")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(file))) {
    const pair = yield* Effect.promise(() => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
    const pkcs8 = new Uint8Array(yield* Effect.promise(() => crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, hex(pkcs8.slice(-32)), { mode: 0o600 });
  }
  const seed = (yield* fs.readFileString(file)).trim();
  const pkcs8 = Uint8Array.from((pkcs8Prefix + seed).match(/../g)!, (pair) => Number.parseInt(pair, 16));
  const jwk = yield* Effect.promise(async () =>
    crypto.subtle.exportKey("jwk", await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]))
  );
  return hex(Uint8Array.from(atob(jwk.x!.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0)));
});

/** Runs `command` until the scope closes, its output (both streams) written to `log`. */
export const spawnLogged = Effect.fn("spawnLogged")(function* (name: string, command: ChildProcess.Command, log: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* fs.makeDirectory(path.dirname(log), { recursive: true });
  const handle = yield* spawner.spawn(command);
  yield* Effect.forkScoped(Stream.run(handle.all, fs.sink(log)));
  yield* Effect.forkScoped(handle.exitCode.pipe(Effect.tap((code) => Console.error(`${name} exited with code ${code}; see ${log}`))));
});

const reachable = (registry: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => client.get(`${registry}/v1/peers`)).pipe(
    Effect.timeout("2 seconds"),
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/**
 * The local registry: the one already listening on `defaultRegistry`, or one started here in workerd
 * (`bun run dev` in `apps/registry`), until the scope closes. Its output goes to `log`.
 */
export const localRegistry = Effect.fn("localRegistry")(function* (log: string) {
  if (yield* reachable(defaultRegistry)) {
    yield* Console.log(`Using the registry at ${defaultRegistry}`);
    return defaultRegistry;
  }
  const path = yield* Path.Path;
  const root = yield* checkout("The local registry");
  yield* Console.log(`Starting the registry in workerd on ${defaultRegistry}; log in ${log}`);
  const env = { MINEKUBE_RELAY_TOKEN: Redacted.value(yield* relayToken), MINEKUBE_DEV_TOKEN: Redacted.value(yield* devToken) };
  yield* spawnLogged("registry", ChildProcess.make("bun", ["run", "dev"], { cwd: path.join(root, "apps/registry"), env, extendEnv: true }), log);
  yield* reachable(defaultRegistry).pipe(
    Effect.filterOrFail((up) => up, () => new RegistryRefused({ status: 0, reason: "not up yet" })),
    Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "60 seconds" }))),
    Effect.mapError(() => new RegistryRefused({ status: 0, reason: `not reachable after 60 s, see ${log}` })),
  );
  return defaultRegistry;
});

export const registryCommand = Command.make("registry", {}, () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* localRegistry(path.join(yield* home, "registry.log"));
    yield* Console.log("The registry runs; stop it with Ctrl-C.");
    return yield* Effect.never;
  }).pipe(Effect.scoped)
).pipe(Command.withDescription(`Run the registry locally in workerd on ${defaultRegistry}, with the development tokens (MINEKUBE_RELAY_TOKEN, MINEKUBE_DEV_TOKEN).`));
