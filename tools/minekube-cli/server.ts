import { localJoin, localUrl } from "./addresses.ts";
import { apiOf, type Config as ProjectConfig, supportedForDev } from "@minekube/vite/Config";
import { writeRelease } from "@minekube/vite/Install";
import { apiSlot, type DevAddresses, defaults as defaultAddresses, devAddresses, devNetworkName, devSlot, localApi as slotApi } from "@minekube/vite/DevSlot";
import { Array, Config, Console, Effect, FileSystem, Option, Path, Record, Schema, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { dual } from "effect/Function";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { defaultMinestom, defaultNetwork, defaultServer } from "./dev.ts";
import { inChosenSlot, slotFlag } from "./slot.ts";
import { home, javaExecutable, runtimeJar, versions } from "./installation.ts";
import { minestomJars } from "./minestom.ts";
import { download, type Pinned, resolve } from "./platforms.ts";
import { devtools } from "./devtools.ts";
import { controlEnvironment } from "./profiler-control.ts";
import { developmentEnvironment } from "./development.ts";
import * as Project from "./project.ts";
import { admit, instanceId, localApi, managerClient, refused, spawnLogged } from "./minekube-api.ts";
import { tokenFile, writeSecret } from "./operator.ts";
import { devServerMarker, minestomAcceptsTransfers, notePid } from "./processes.ts";
import { irohRelayOf, relayBinary, relayCommandLine, slotRelay } from "./relay.ts";
import { rcon, type RconTarget } from "./rcon.ts";
import { loggedReady, runUntilStopped, stopOverRcon } from "./stop.ts";
import { updateVelocityConfig, velocityConfig } from "./velocity.ts";
import { commandApi, resolveApi } from "./apis.ts";
import { ensureEula, eulaMissing } from "./eula.ts";

class ServerSetupFailed extends Schema.TaggedError<ServerSetupFailed, { readonly brand: unique symbol }>()("ServerSetupFailed", { message: Schema.String }) {}

export class NotLocalApi extends Schema.TaggedError<NotLocalApi, { readonly brand: unique symbol }>()("NotLocalApi", { api: Schema.String }) {
  override get message() {
    return `A dev server is the login server of the Minekube API on this machine only, whose tokens mk makes; ${this.api} is another. Leave out --login-server (and dev.loginServer), or use the local API`;
  }
}

/** The port of `api` when it is the local API of a dev slot (`mk api`), whose tokens mk makes. */
export const localPort = (api: string) => {
  const url = URL.parse(api);
  if (url === null || !Array.contains(["localhost", "127.0.0.1"], url.hostname)) return Option.none<number>();
  const port = Number(url.port);
  return Option.map(apiSlot(port), () => port);
};

/**
 * What a dev server in `directory` needs to run as a deployed one does. Joined to a network at the local API, it gets
 * that API and the slot's relay, started unless they run, and players join it at `<network>.localhost:<relay port>`.
 * As the login server of the local API (`loginServer`), as Minekube's hub is of Minekube's, it gets a token for the
 * role `login` in `login.token` there, renewed while the scope is open, and the environment a deployed hub reads it
 * from: `MINEKUBE_API` and `MINEKUBE_LOGIN_TOKEN`, both empty otherwise, so none comes through from mk's own
 * environment. Gives that environment, and where players join.
 */
export const asDeployed = Effect.fn("asDeployed")(function* (directory: string, options: {
  readonly join: Option.Option<string>;
  readonly api: string;
  readonly loginServer: boolean;
}) {
  const path = yield* Path.Path;
  const addresses = yield* devAddresses;
  const local = localPort(options.api);
  if (options.loginServer && Option.isNone(local)) return yield* NotLocalApi.make({ api: options.api });
  if (Option.isSome(local) && (options.loginServer || Option.isSome(options.join))) {
    const minekubeHome = yield* home;
    yield* localApi(path.join(minekubeHome, "logs", `api-${local.value}.log`), local.value);
  }
  const relayed = Option.isSome(local) && Option.isSome(options.join);
  if (relayed && Option.isSome(options.join)) yield* slotRelay(options.api, options.join.value);
  const env = { MINEKUBE_API: "", MINEKUBE_LOGIN_TOKEN: "" };
  if (options.loginServer && Option.isSome(local)) {
    // The local API trusts login tokens for its own URL, http://localhost:<port>, however --api spelled it.
    const api = `http://localhost:${local.value}`;
    const file = path.join(directory, "login.token");
    yield* tokenFile("login", file, api);
    yield* Console.log(`The dev server is the login server of ${api}: a game on it gives players codes for mk login`);
    env.MINEKUBE_API = api;
    env.MINEKUBE_LOGIN_TOKEN = file;
  }
  return {
    env,
    joinAt: (address: string | undefined) => (relayed && Option.isSome(options.join) ? `${options.join.value}.${localJoin(addresses.relay)}` : address),
  };
});

/**
 * The API of a dev server that joins no network: `project`'s, as `--api`, the project and the build name it; but the
 * local one of this slot for the login server of the local API, which only the local one can have.
 */
export const privateApi = <E, R>({ project, loginServer }: { readonly project: Effect.Effect<string, E, R>; readonly loginServer: boolean }) =>
  project.pipe(Effect.filterOrElse((api) => !loginServer || Option.isSome(localPort(api)), () => Effect.flatMap(slotApi, resolveApi)));

/** JSON as people read it, for the files a server and its connector read. */
const PrettyJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });

type Labels = { readonly [key: string]: string };

/** A flat world: bedrock, two layers of dirt and grass on top, in plains. */
const flatWorld = `{"layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:dirt","height":2},{"block":"minecraft:grass_block","height":1}],"biome":"minecraft:plains"}`;

interface PaperOptions {
  readonly port: number;
  readonly rconPort: number;
  readonly motd: string;
  /** The Velocity forwarding secret, for a backend that accepts players only through the network's proxy. */
  readonly forwardingSecret?: string;
  /** The only address it listens on: `localServer`, this machine only, unless another is given (`""` is every one). */
  readonly host?: string;
  /** The project folder whose Paper version it runs, if not the current directory. */
  readonly project?: string;
}

/**
 * Where the servers `mk` runs on this machine listen: the dev server, the dev network's, the process host's. Nobody
 * else on the network reaches them but through a relay, where a server in offline mode would let anyone take any name.
 */
export const localServer = "127.0.0.1";

const properties = (options: PaperOptions, rconPassword: string) => Array.join([
  `server-port=${options.port}`,
  `server-ip=${options.host ?? localServer}`,
  "online-mode=false",
  "gamemode=creative",
  "level-type=minecraft\\:flat",
  `generator-settings=${flatWorld}`,
  "generate-structures=false",
  // New Paper servers turn the allowlist on; dev players join as offline players of any name.
  "white-list=false",
  // Players come from another server by Minecraft's transfer too, as the hub sends them, and as in Kubernetes.
  "accepts-transfers=true",
  `motd=${options.motd}`,
  // Local console access for tests and tools; the password is new for every server.
  "enable-rcon=true",
  `rcon.port=${options.rconPort}`,
  `rcon.password=${rconPassword}`,
  "",
], "\n");

/**
 * The build of `project` a dev server runs: the version the project in `root` (the current directory) names (`paper.version`,
 * `velocity.version` in its vite.config.ts), so the server matches the project's types; else the one this CLI pins
 * (`apps/*-runtime/gradle.properties`, a release's manifest). A version without a build is its newest stable build,
 * or without PaperMC the newest one in `jars`.
 */
const platformBuild = Effect.fn("platformBuild")(function* (project: "paper" | "velocity", jars: string, root = ".") {
  const path = yield* Path.Path;
  const config = yield* Project.configIfAny(path.resolve(root));
  const release = Option.flatMapNullishOr(config, (named) => named[project]);
  if (Option.isSome(release)) return yield* resolve(project, release.value, [jars]);
  const pinned = yield* versions;
  return { project, ...pinned[project] } satisfies Pinned;
});

/** Records the build a dev server in `directory` runs, for `mk dev` to compare with a project's version. */
const recordBuild = (directory: string, pinned: Pinned) => writeRelease(directory, { version: pinned.version, build: Number(pinned.build) });

/**
 * The plugins every dev network backend runs next to the Minekube runtime: ViaVersion and ViaBackwards,
 * so a client older than the backends (any protocol Velocity serves) can play. On the backends rather than
 * the proxy: there Via sees the server's state (blocks, inventories, entities) for its translation, as its
 * authors recommend, while Velocity already speaks every client's protocol itself.
 */
const backendPlugins = [
  {
    name: "ViaVersion-5.12.3.jar",
    url: "https://cdn.modrinth.com/data/P1OZGk5p/versions/MBRBVfoZ/ViaVersion-5.12.3.jar",
    sha512: "9255b7d27e4753b4f1c276136f238cb62f6e72205b84179f9968b1334188f9adb4ed88e7db8f3784008434cfcbaf3ccdacd0bc4267b0c5da7aaa227b4bde65fe",
  },
  {
    name: "ViaBackwards-5.12.3.jar",
    url: "https://cdn.modrinth.com/data/NpvuJQoq/versions/Z5xofDU6/ViaBackwards-5.12.3.jar",
    sha512: "b12ab40b131cef51458548bbd462a0c1322c66367749bb667ba869c0c8ccd17ad02633a6374356e420ff4ab7fe04086d865a9ab30fad6091588c988c0108fd7e",
  },
] as const;

/** Downloads a pinned plugin into `directory` unless it is there, verified by its SHA-512, and returns its path. */
const downloadPlugin = Effect.fn("downloadPlugin")(function* (plugin: typeof backendPlugins[number], directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const destination = path.join(directory, plugin.name);
  if (yield* fs.exists(destination)) return destination;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
  yield* Console.log(`Downloading ${plugin.name}`);
  const body = yield* client.get(plugin.url).pipe(Effect.flatMap((response) => response.arrayBuffer));
  const bytes = new Uint8Array(body);
  if ((yield* digest.digestHex(Digest.sha512, bytes)) !== plugin.sha512) {
    return yield* ServerSetupFailed.make({ message: `Checksum mismatch for ${plugin.name}` });
  }
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFile(destination, bytes);
  return destination;
});

const acceptEula = Effect.fn("acceptEula")(function* (directory: string, eula: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const eulaFile = path.join(directory, "eula.txt");
  if (yield* fs.exists(eulaFile)) return;
  if (!eula) return yield* ServerSetupFailed.make({ message: eulaMissing });
  yield* fs.writeFileString(eulaFile, "eula=true\n");
});

/**
 * Writes the `server.properties` of the Paper server in `directory`: new with an RCON password of its own, else its
 * ports and address set, transfers accepted, and the rest kept. Mode 600, as it holds the RCON password: written new each time, so an
 * older file's mode goes too. Paper keeps the mode when it saves the file.
 */
export const writeServerProperties = Effect.fn("writeServerProperties")(function* (directory: string, options: PaperOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const propertiesFile = path.join(directory, "server.properties");
  if (yield* fs.exists(propertiesFile)) {
    const current = yield* fs.readFileString(propertiesFile);
    const ports = setLine(setLine(current, "server-port=", `${options.port}`), "rcon.port=", `${options.rconPort}`);
    const transfers = setLine(ports, "accepts-transfers=", "true");
    yield* writeSecret(propertiesFile, noSpawnProtection(setLine(transfers, "server-ip=", options.host ?? localServer)));
  } else {
    const random = yield* SecureRandom.SecureRandom;
    const rconPassword = yield* random.uuidV4();
    yield* writeSecret(propertiesFile, noSpawnProtection(properties(options, rconPassword)));
  }
});

/**
 * Sets up a Paper server with the Minekube runtime in `directory` and returns the path of the jar to start,
 * downloaded into `jars` (the server's own directory unless servers share it).
 */
export const preparePaper = Effect.fn("preparePaper")(function* (directory: string, options: PaperOptions, runtimeJar: string, eula: boolean, jars = directory) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(directory, "plugins"), { recursive: true });
  yield* acceptEula(directory, eula);
  yield* writeServerProperties(directory, options);
  if (options.forwardingSecret !== undefined) {
    // Paper fills in every other setting; this one makes it accept players only through the proxy.
    const paperGlobal = path.join(directory, "config/paper-global.yml");
    if (!(yield* fs.exists(paperGlobal))) {
      yield* fs.makeDirectory(path.dirname(paperGlobal), { recursive: true });
      yield* fs.writeFileString(paperGlobal, `proxies:\n  velocity:\n    enabled: true\n    online-mode: false\n    secret: '${options.forwardingSecret}'\n`);
    }
  }
  yield* fs.copyFile(runtimeJar, path.join(directory, "plugins/minekube-paper-runtime.jar"));
  // A new version downloads its jar; the world upgrades on the next start.
  const paper = yield* platformBuild("paper", jars, options.project);
  const jar = yield* download(paper, jars);
  yield* recordBuild(directory, paper);
  return path.join(jars, jar);
});

/**
 * No spawn protection, as on every managed instance (the process host's and Kubernetes' `server.properties`): which
 * blocks players may change is the game's to say, and Paper's default (16 blocks, once the server has an operator)
 * would differ between a server with operators and one without.
 */
const noSpawnProtection = (text: string) => setLine(text, "spawn-protection=", "0");

/** Sets the line starting with `prefix` (a key and its separator) to `value`, or adds it, in the text's line endings (Java writes \r\n on Windows). */
export const setLine: {
  (prefix: string, value: string): (text: string) => string;
  (text: string, prefix: string, value: string): string;
} = dual(3, (text: string, prefix: string, value: string) => {
  const eol = String.includes("\r\n")(text) ? "\r\n" : "\n";
  const lines = String.split(text, eol);
  const index = Array.findFirstIndex(lines, String.startsWith(prefix));
  if (Option.isNone(index)) lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, prefix + value);
  else lines[index.value] = prefix + value;
  return Array.join(lines, eol);
});

/**
 * The local network `mk server --network` runs: a relay where players join, in front of Velocity and two
 * Paper servers, each with its runtime and a connector, each listening on loopback only. Velocity finds the
 * servers by their labels through the registry.
 */
const networkOf = (addresses: DevAddresses) => ({
  name: devNetworkName,
  /** `port` is where players join the proxy: the relay. Velocity itself listens on `bind`, on loopback. */
  proxy: { name: "velocity", port: addresses.network.relay, bind: addresses.network.velocity },
  servers: [
    { name: "lobby", ...addresses.network.lobby, labels: { stage: "lobby" } },
    { name: "arena", ...addresses.network.arena, labels: { game: "arena" } },
  ],
  /** The local API it uses, and the devtools its recordings go to. */
  apiPort: addresses.api,
  devtoolsPort: addresses.devtools,
} as const);

/** The dev network on this machine, in the dev slot MINEKUBE_DEV_SLOT names. */
export const devNetwork = Effect.map(devAddresses, networkOf);

const selectorOf = (labels: Labels) => Array.join(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), ",");

/** The connector calls its Rust library through FFM; without this, the JVM warns on the first call. */
export const nativeAccess = "--enable-native-access=ALL-UNNAMED";

/** How long a Paper server has, once asked to stop, to save its worlds and exit before it is killed. */
const stopWithin = "60 seconds";

/**
 * The dev network, its servers development instances (`developmentEnvironment`): the developer, who `mk` is logged in
 * as at `account`, becomes an operator by the UUID their name gives, as Velocity runs in offline mode.
 */
const runNetwork = Effect.fn("runNetwork")(function* (javaFlag: Option.Option<string>, eula: boolean, account: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const network = yield* devNetwork;
  const java = yield* javaExecutable(javaFlag);
  const root = yield* defaultNetwork;
  const proxy = path.join(root, network.proxy.name);
  yield* fs.makeDirectory(path.join(proxy, "plugins"), { recursive: true });
  const secretFile = path.join(proxy, "forwarding.secret");
  if (!(yield* fs.exists(secretFile))) {
    const random = yield* SecureRandom.SecureRandom;
    const made = yield* random.uuidV4();
    yield* fs.writeFileString(secretFile, made);
  }
  const secretText = yield* fs.readFileString(secretFile);
  const secret = String.trim(secretText);
  const configFile = path.join(proxy, "velocity.toml");
  const settings = { bind: `127.0.0.1:${network.proxy.bind}` };
  if (yield* fs.exists(configFile)) {
    const config = yield* fs.readFileString(configFile);
    const updated = yield* updateVelocityConfig(configFile, config, settings);
    yield* fs.writeFileString(configFile, updated);
  } else {
    yield* fs.writeFileString(configFile, velocityConfig({ ...settings, servers: network.servers, secretFile: "forwarding.secret" }));
  }

  // The API, then the relay, which announces itself there; then each instance's key, put into the network.
  const api = yield* localApi(path.join(root, "api.log"), network.apiPort);
  const irohRelay = yield* irohRelayOf;
  const relayExecutable = yield* relayBinary;
  const relayDirectory = path.join(root, "relay");
  yield* fs.makeDirectory(relayDirectory, { recursive: true });
  const relay = yield* relayCommandLine({ listen: `127.0.0.1:${network.proxy.port}`, api, defaultNetwork: Option.some(network.name) }, relayDirectory);
  yield* Console.log(`Starting the relay on 127.0.0.1:${network.proxy.port}; log in ${path.join(relayDirectory, "relay.log")}`);
  yield* spawnLogged("The relay", ChildProcess.make(relayExecutable, relay.args, { cwd: relayDirectory, env: relay.env, extendEnv: true }), path.join(relayDirectory, "relay.log"));
  const connect = Effect.fn("connect")(function* (plugin: string, config: { readonly labels: Labels; readonly servers?: Labels }) {
    yield* fs.makeDirectory(plugin, { recursive: true });
    const id = yield* instanceId(path.join(plugin, "instance.key"));
    yield* admit(api, id, network.name);
    const json = yield* Schema.encodeEffect(PrettyJson)({ relays: [irohRelay.url], directory: { api }, ...config });
    yield* fs.writeFileString(path.join(plugin, "connector.json"), `${json}\n`);
  });
  yield* connect(path.join(proxy, "plugins/minekube"), {
    labels: { "minekube.com/entry": "true" },
    servers: Record.fromEntries(Array.map(network.servers, ({ name, labels }) => [name, selectorOf(labels)] as const)),
  });
  for (const server of network.servers) yield* connect(path.join(root, server.name, "plugins/Minekube"), { labels: server.labels });

  const environment = yield* developmentEnvironment(account, { onlineMode: false, host: localServer });
  const paperRuntime = yield* runtimeJar("paper-runtime");
  const velocityRuntime = yield* runtimeJar("velocity-runtime");
  yield* fs.copyFile(velocityRuntime, path.join(proxy, "plugins/minekube-velocity-runtime.jar"));
  const velocity = yield* platformBuild("velocity", proxy);
  const velocityJar = yield* download(velocity, proxy);
  yield* recordBuild(proxy, velocity);
  const plugins = yield* Effect.forEach(backendPlugins, (plugin) => downloadPlugin(plugin, path.join(root, "plugins")), { concurrency: 1 });

  for (const server of network.servers) {
    const directory = path.join(root, server.name);
    const jar = yield* preparePaper(directory, { ...server, motd: `Minekube network ${server.name}`, forwardingSecret: secret }, paperRuntime, eula, root);
    for (const plugin of plugins) yield* fs.copyFile(plugin, path.join(directory, "plugins", path.basename(plugin)));
    yield* Console.log(`Starting ${server.name} (Paper) in ${directory} on 127.0.0.1:${server.port}, RCON ${server.rconPort}; log in logs/latest.log`);
    // Stopped over RCON, so it saves its world on Windows too, where a signal kills it at once.
    yield* Effect.forkScoped(runUntilStopped({
      command: ChildProcess.make(java, ["-Xms256M", "-Xmx512M", nativeAccess, "-jar", jar, "--nogui"], {
        cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore", env: environment, extendEnv: true,
      }),
      stop: stopOverRcon(rconOf(directory)),
      within: stopWithin,
      ready: (since) => loggedReady({ log: path.join(directory, "logs/latest.log"), since, platform: "paper" }),
    }).pipe(Effect.tap((code) => Console.error(`${server.name} exited with code ${code}`))));
  }

  yield* Effect.forkScoped(devtools(network.devtoolsPort, [
    { label: "velocity", root: path.join(proxy, "plugins/minekube/recordings") },
    ...Array.map(network.servers, ({ name }) => ({ label: name, root: path.join(root, name, "plugins/Minekube/recordings") })),
  ]));
  yield* Console.log(`Starting Velocity in ${proxy} on 127.0.0.1:${network.proxy.bind}; join ${localJoin(network.proxy.port)} (the relay)`);
  // The proxy owns the console; stopping it (`end`) stops the network.
  yield* spawner.exitCode(ChildProcess.make(java, ["-Xms128M", "-Xmx512M", nativeAccess, "-jar", velocityJar], {
    cwd: proxy, stdin: "inherit", stdout: "inherit", stderr: "inherit", env: environment, extendEnv: true,
  }));
});

/**
 * Makes the dev server in `directory` public in `network`, or private again without one. Public: its key is put into
 * the network (as its owner, `mk login`), its connector dials out to the relay, and it runs in online mode, as anyone
 * can reach it. Private: no connector, offline mode, `localhost` only. Returns the address players join at. `data` is
 * the runtime's folder in it, where the connector reads `connector.json`.
 */
const publish = Effect.fn("publish")(function* (directory: string, data: string, network: Option.Option<string>, api: string, relay: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugin = path.join(directory, data);
  const connectorFile = path.join(plugin, "connector.json");
  // The invite the connector joins with: used once, then the key is in the network.
  const inviteFile = path.resolve(plugin, "network-invite");
  const propertiesFile = path.join(directory, "server.properties");
  const online = (on: boolean) =>
    Effect.flatMap(fs.readFileString(propertiesFile), (text) => fs.writeFileString(propertiesFile, setLine(text, "online-mode=", on ? "true" : "false")));
  if (Option.isNone(network)) {
    if (yield* fs.exists(inviteFile)) yield* fs.remove(inviteFile);
    if (yield* fs.exists(connectorFile)) {
      yield* fs.remove(connectorFile);
      yield* Console.log("The dev server is private again: no connector, offline mode");
    }
    yield* online(false);
    return undefined;
  }
  // An invite, as for any server: an owner cannot put a key into a network by itself. The API answers with it where
  // players join the network and which relays it knows; without any, the server dials the local relay.
  const client = yield* managerClient(api);
  const invite = yield* refused(client.admin.invite({ payload: { network: network.value } }));
  const known = Option.orElse(relay, () => Array.head(invite.relays));
  const relayUrl = Option.isSome(known) ? known.value : (yield* irohRelayOf).url;
  yield* fs.makeDirectory(plugin, { recursive: true });
  yield* fs.writeFileString(inviteFile, invite.token, { mode: 0o600 });
  const connector = yield* Schema.encodeEffect(PrettyJson)({
    relays: [relayUrl],
    directory: { api },
    join: { network: network.value, token: inviteFile },
    labels: { "minekube.com/entry": "true" },
  });
  yield* fs.writeFileString(connectorFile, `${connector}\n`);
  yield* online(true);
  return Option.isSome(known) ? invite.address : `${network.value} (through the relay at ${relayUrl})`;
});

/** The data folder of the Minekube runtime in a server's directory, by platform. */
export const runtimeData = { paper: "plugins/Minekube", minestom: "minekube" } as const;

/** The Minestom release a dev server runs: the one the project names (`minestom.version`), else the one this CLI pins. */
const minestomRelease = (project: Option.Option<ProjectConfig>) =>
  Option.match(Option.flatMapNullishOr(project, (config) => config.minestom?.version), {
    onSome: Effect.succeed,
    onNone: () => Effect.map(versions, (pinned) => pinned.minestom),
  });

/**
 * Sets up a Minestom server with the Minekube runtime in `directory`, listening on `port` of this machine only
 * (`localServer`), and returns its class path: the runtime's jar, then Minestom's and those of everything it loads,
 * from Maven Central into the Minekube home's cache. Minestom is a library, not Mojang's server, so there is no EULA to accept; `server.properties` holds what
 * the runtime reads (`server-ip`, `server-port`, `online-mode`).
 */
export const prepareMinestom = Effect.fn("prepareMinestom")(function* (directory: string, port: number, version: string, runtime: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(directory, runtimeData.minestom), { recursive: true });
  const propertiesFile = path.join(directory, "server.properties");
  const current = (yield* fs.exists(propertiesFile)) ? yield* fs.readFileString(propertiesFile) : "online-mode=false\n";
  yield* fs.writeFileString(propertiesFile, setLine(setLine(current, "server-port=", `${port}`), "server-ip=", localServer));
  const jar = path.join(directory, "minekube-minestom-runtime.jar");
  yield* fs.copyFile(runtime, jar);
  const root = yield* home;
  const jars = yield* minestomJars(version, path.join(root, "cache"));
  yield* writeRelease(directory, { version });
  return [jar, ...jars];
});

/** Which server `mk server` runs: the one `--platform` names, else Minestom for a project of Minestom bundles only, else Paper. */
export const serverPlatform: {
  (project: Option.Option<ProjectConfig>): (flag: Option.Option<"paper" | "minestom">) => "paper" | "minestom";
  (flag: Option.Option<"paper" | "minestom">, project: Option.Option<ProjectConfig>): "paper" | "minestom";
} = dual(2, (flag: Option.Option<"paper" | "minestom">, project: Option.Option<ProjectConfig>): "paper" | "minestom" =>
  Option.getOrElse(flag, () => {
    const platforms = Option.match(project, { onNone: () => [], onSome: (config) => Array.map(Record.values(config.bundles), (bundle) => bundle.platform) });
    return Array.contains(platforms, "minestom") && !Array.contains(platforms, "paper") ? "minestom" : "paper";
  }));

/** The first dev slot's ports, for the help. */
const defaults = networkOf(defaultAddresses);

class NoRcon extends Schema.TaggedError<NoRcon, { readonly brand: unique symbol }>()("NoRcon", { directory: Schema.String }) {
  override get message() {
    return `The server in ${this.directory} has no RCON (a Minestom server, or one mk server did not set up): run the command in its console.`;
  }
}

/** The RCON of the server in `directory`, as its server.properties sets it up; `mk server` turns it on. */
export const rconOf = Effect.fn("rconOf")(function* (directory: string) {
  const settings = yield* readProperties(directory).pipe(Effect.mapError(() => NoRcon.make({ directory })));
  const port = settings.get("rcon.port");
  if (settings.get("enable-rcon") !== "true" || port === undefined) return yield* NoRcon.make({ directory });
  return { host: "127.0.0.1", port: Number(port), password: settings.get("rcon.password") ?? "" } satisfies RconTarget;
});

const execCommand = Command.make("exec", {
  command: Argument.String("command").pipe(Argument.atLeast(1), Argument.withDescription("The server command and its arguments, without the slash: op Bot, tp Bot 0 64 0.")),
  server: Flag.String("server").pipe(Flag.optional, Flag.withMetavar("dir"), Flag.withDescription("The server's directory. Defaults to the dev server of the slot.")),
  slot: slotFlag,
}, ({ command, server, slot }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const project = yield* Project.configIfAny(path.resolve("."));
    yield* inChosenSlot(slot, project)(Effect.gen(function* () {
      const directory = Option.isSome(server) ? path.resolve(server.value) : yield* defaultServer;
      const target = yield* rconOf(directory);
      const reply = yield* rcon(target, Array.join(command, " "));
      if (reply !== "") yield* Console.log(reply);
    }));
  }),
).pipe(
  Command.withShortDescription("Run a console command on the dev server"),
  Command.withDescription("Run a command on the running dev server, as its console does, over RCON, and print its answer."),
);

export const serverCommand = Command.make("server", {
  server: Flag.String("server").pipe(Flag.optional, Flag.withMetavar("dir"), Flag.withDescription(
    "The server's directory. Defaults to server in the Minekube home (minestom for Minestom).",
  )),
  platform: Flag.Literals("platform", ["paper", "minestom"]).pipe(Flag.optional, Flag.withDescription(
    "The server to run, on the same port either way; Minestom has no RCON. Defaults to minestom in a project whose bundles are all Minestom bundles, else paper.",
  )),
  java: Flag.String("java").pipe(Flag.optional, Flag.withMetavar("path"), Flag.withDescription(
    "The Java executable. Defaults to the pinned Oracle GraalVM, which JIT-compiles game code, downloaded once into the Minekube home (in a checkout, java from the PATH).",
  )),
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription("Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) and remember it on this machine, as mk eula accept does. A person at a terminal is asked instead.")),
  network: Flag.Boolean("network").pipe(Flag.withDefault(false), Flag.withDescription(
    `Run the dev network in the Minekube home's network directory instead: players join the relay on port ${defaults.proxy.port}, which passes them over iroh to Velocity ` +
      `with the Minekube plugin, in front of ${Array.join(Array.map(defaults.servers, ({ name, port }) => `${name} (${port})`), " and ")}, Paper servers ` +
      "that only accept players through it (modern forwarding). Everything listens on loopback only; the API runs in workerd (mk api). MINEKUBE_DEV_SLOT moves every port.",
  )),
  join: Flag.String("join").pipe(Flag.optional, Flag.withMetavar("network"), Flag.withDescription(
    "Make the dev server public in a network you own (mk login, mk network create): players join <network>.<domain> through the network's relay, without an open port, " +
      "and it runs in online mode, as anyone can reach it. Defaults to dev.join in the current directory's vite.config.ts; without either, the server is private.",
  )),
  api: Flag.String("api").pipe(
    Flag.withFallbackConfig(Config.String("MINEKUBE_API")),
    Flag.optional,
    Flag.withMetavar("api"),
    Flag.withDescription("The Minekube API for --join: local, a name this build knows, or a URL; or MINEKUBE_API. Defaults to the API the current directory's vite.config.ts names, else the API this build was made for."),
  ),
  relay: Flag.String("relay").pipe(Flag.optional, Flag.withMetavar("url"), Flag.withDescription("The relay's iroh URL for --join. Defaults to the first relay the Minekube API knows, else the local one.")),
  slot: slotFlag,
  loginServer: Flag.Boolean("login-server").pipe(Flag.withDefault(false), Flag.withDescription(
    "Make the dev server the login server of the local Minekube API, as Minekube's hub is of Minekube's: mk keeps a short-lived token for the role login in the server's folder (login.token) " +
      "and gives the server MINEKUBE_API and MINEKUBE_LOGIN_TOKEN (that file), so a game on it can give players one-time codes for mk login. Defaults to dev.loginServer in the current directory's vite.config.ts.",
  )),
  profile: Flag.Boolean("profile").pipe(Flag.withDefault(false), Flag.withDescription(
    "Record from the start: the runtime keeps a ring of the last 10 minutes (JFR) that mk profile snapshot saves. Defaults to profile.ring in the current directory's vite.config.ts. " +
      "Without it, mk profile start begins a recording at any time.",
  )),
  port: Flag.Int("port").pipe(Flag.optional, Flag.withMetavar("port"), Flag.withDescription(`The port players join at. Defaults to dev.port in vite.config.ts, else the slot's (${defaultAddresses.server.port} in slot 0).`)),
}, ({ server, platform: platformFlag, java: javaFlag, eula, network, join: joinFlag, api: apiFlag, relay, slot, port: portFlag, loginServer, profile }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // A project here says where its dev server is public (dev.join) and at which API, as --join and --api do, and in
    // which slot and on which port it runs.
    const project = yield* Project.configIfAny(path.resolve("."));
    return yield* inChosenSlot(slot, project)(runServer({ server, platformFlag, javaFlag, eula, network, joinFlag, apiFlag, relay, portFlag, project, loginServer, profile }));
  }).pipe(Effect.scoped),
).pipe(
  Command.withShortDescription("Run the local dev server, or the dev network"),
  Command.withDescription(
    "Set up and run the local dev server, Paper or Minestom, with the Minekube runtime and the Effect UI devtools; with --network, the dev network instead.\n\n" +
      "Started in a project folder, it runs the Paper, Minestom or Velocity version the project's vite.config.ts names; elsewhere the one this CLI pins.",
  ),
  Command.withExamples([
    { command: "mk server --accept-eula", description: "Start the dev server, accepting the Minecraft EULA for it" },
    { command: "mk server --network", description: "Start the dev network: the relay, Velocity, lobby and arena" },
    { command: "mk server exec op Steve", description: "Run a console command on the running dev server" },
  ]),
  Command.withSubcommands([execCommand]),
);

interface ServerOptions {
  readonly server: Option.Option<string>;
  readonly platformFlag: Option.Option<"paper" | "minestom">;
  readonly javaFlag: Option.Option<string>;
  readonly eula: boolean;
  readonly network: boolean;
  readonly joinFlag: Option.Option<string>;
  readonly apiFlag: Option.Option<string>;
  readonly relay: Option.Option<string>;
  readonly portFlag: Option.Option<number>;
  readonly project: Option.Option<ProjectConfig>;
  readonly loginServer: boolean;
  readonly profile: boolean;
}

/** `mk server` in its slot. */
const runServer = Effect.fn("runServer")(function* (
  { server, platformFlag, javaFlag, eula, network, joinFlag, apiFlag, relay, portFlag, project, loginServer: loginServerFlag, profile: profileFlag }: ServerOptions,
) {
    // Once on this machine: the flag, a remembered acceptance, or a person's yes.
    const accepted = yield* ensureEula(eula);
    // The API of a private instance: only the local one matters.
    const local = Option.match(project, {
      onNone: () => Option.match(apiFlag, { onNone: () => slotApi, onSome: Effect.succeed }),
      onSome: apiOf(apiFlag),
    }).pipe(Effect.flatMap(resolveApi));
    if (network) return yield* Effect.flatMap(local, (account) => runNetwork(javaFlag, accepted, account));
    const path = yield* Path.Path;
    if (Option.isSome(project)) yield* supportedForDev(project.value);
    const join = Option.orElse(joinFlag, () => Option.flatMapNullishOr(project, (config) => config.dev?.join));
    // Public in a network at the API mk deploy would use (--api, MINEKUBE_API, the project's, this build's); private
    // otherwise.
    const loginServer = loginServerFlag || Option.exists(project, (config) => config.dev?.loginServer === true);
    const api = Option.isSome(join)
      ? yield* commandApi(apiFlag, { project: Option.flatMapNullishOr(project, (config) => config.api), fallback: "build" })
      : yield* privateApi({ project: local, loginServer });
    const profile = profileFlag || Option.exists(project, (config) => config.profile?.ring === true);
    const platform = serverPlatform(platformFlag, project);
    const directory = server._tag === "Some" ? path.resolve(server.value) : yield* (platform === "minestom" ? defaultMinestom : defaultServer);
    const java = yield* javaExecutable(javaFlag);
    const addresses = yield* devAddresses;
    const port = Option.getOrElse(Option.orElse(portFlag, () => Option.fromNullishOr(Option.getOrUndefined(project)?.dev?.port)), () => addresses.server.port);
    const { run } = platform === "minestom"
      ? yield* preparedMinestom({ directory, java, join, api, relay, port, project, loginServer, profile, console: true })
      : yield* preparedPaper({ directory, java, eula: accepted, join, api, relay, port, project: ".", loginServer, profile, console: true });
    yield* run;
});

/**
 * Sets up the Paper dev server in `directory`, with the runtime and the devtools, and gives what runs it, until it
 * stops or the scope closes: the setup's steps end before anything else prints. With `console` it takes the terminal,
 * as `mk server` does; without, as `mk dev` runs it, its log stays in `logs/`.
 */
export const preparedPaper = Effect.fn("preparedPaper")(function* (options: {
  readonly directory: string;
  readonly java: string;
  readonly eula: boolean;
  readonly join: Option.Option<string>;
  readonly api: string;
  readonly relay: Option.Option<string>;
  readonly port: number;
  /** The project folder whose Paper version it runs. */
  readonly project: string;
  /** Whether it is the login server of the local API (`--login-server`, `dev.loginServer`). */
  readonly loginServer: boolean;
  /** Whether it records from its start (`--profile`, `profile.ring`). */
  readonly profile: boolean;
  readonly console: boolean;
}) {
  const { directory, port } = options;
  const path = yield* Path.Path;
  const addresses = yield* devAddresses;
  const slot = yield* devSlot;
  const runtime = yield* runtimeJar("paper-runtime");
  const jar = yield* preparePaper(directory, { ...addresses.server, port, motd: "Minekube Games dev server", project: options.project }, runtime, options.eula);
  const deployed = yield* asDeployed(directory, options);
  const profiler = yield* controlEnvironment({ ring: options.profile });
  const published = yield* publish(directory, runtimeData.paper, options.join, options.api, options.relay);
  const address = deployed.joinAt(published);
  yield* Effect.forkScoped(devtools(
    addresses.devtools,
    [{ label: "server", root: path.join(directory, "plugins/Minekube/recordings") }],
    path.join(directory, "../clients"),
  ));
  const joins = address === undefined ? "" : `; players join ${address}`;
  if (options.console) {
    // Where to go from here, once the server runs: the commands of other terminals read the slot from MINEKUBE_DEV_SLOT.
    const others = slot === 0 ? "" : ` Other mk commands reach this slot with MINEKUBE_DEV_SLOT=${slot}.`;
    yield* Console.log(`Starting ${path.basename(jar)} in ${directory} on port ${port}${joins}`);
    yield* Console.log(
      `Dev slot ${slot}: join ${localJoin(port)} (or mk client); devtools ${localUrl(addresses.devtools)}; server commands with mk server exec <command> (RCON ${addresses.server.rconPort}).${others}`,
    );
  } else yield* Console.log(`The dev server starts on ${localJoin(port)}${joins}; its log: ${path.join(directory, "logs/latest.log")}`);
  // A development instance, in online mode once public (publish): every player sees the notices, the developer is an operator.
  const environment = yield* developmentEnvironment(options.api, { onlineMode: Option.isSome(options.join), host: localServer });
  const io = options.console ? "inherit" : "ignore";
  const command = ChildProcess.make(options.java, [devServerMarker(directory), "-Xms512M", "-Xmx2G", nativeAccess, "-jar", jar, "--nogui"], {
    cwd: directory, stdin: io, stdout: io, stderr: io, detached: false, forceKillAfter: stopWithin, env: { ...environment, ...deployed.env, ...profiler }, extendEnv: true,
  });
  return {
    // Stopped over RCON, so it saves its world on Windows too, where a signal kills it at once.
    run: runUntilStopped({
      command,
      stop: stopOverRcon(rconOf(directory)),
      within: stopWithin,
      started: (handle) => notePid({ directory, pid: handle.pid }),
      // One that has not loaded its worlds yet never exits by itself: killed after 5 s, as it has nothing to save.
      ready: (since) => loggedReady({ log: path.join(directory, "logs/latest.log"), since, platform: "paper" }),
    }),
  };
});

/**
 * Sets up the Minestom dev server in `directory`, with the runtime and the devtools, and gives what runs it, as
 * `preparedPaper` does for Paper: the Minestom release `project` names, else the pinned one.
 */
export const preparedMinestom = Effect.fn("preparedMinestom")(function* (options: {
  readonly directory: string;
  readonly java: string;
  readonly join: Option.Option<string>;
  readonly api: string;
  readonly relay: Option.Option<string>;
  readonly port: number;
  readonly project: Option.Option<ProjectConfig>;
  /** Whether it is the login server of the local API (`--login-server`, `dev.loginServer`). */
  readonly loginServer: boolean;
  /** Whether it records from its start (`--profile`, `profile.ring`). */
  readonly profile: boolean;
  readonly console: boolean;
}) {
  const { directory, port } = options;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const addresses = yield* devAddresses;
  const slot = yield* devSlot;
  const version = yield* minestomRelease(options.project);
  const runtime = yield* runtimeJar("minestom-runtime");
  const classPath = yield* prepareMinestom(directory, port, version, runtime);
  const deployed = yield* asDeployed(directory, options);
  const profiler = yield* controlEnvironment({ ring: options.profile });
  const published = yield* publish(directory, runtimeData.minestom, options.join, options.api, options.relay);
  const address = deployed.joinAt(published);
  yield* Effect.forkScoped(devtools(addresses.devtools, [{ label: "server", root: path.join(directory, runtimeData.minestom, "recordings") }], path.join(directory, "../clients")));
  const joins = address === undefined ? "" : `; players join ${address}`;
  if (options.console) {
    // Where to go from here, once the server runs: the commands of other terminals read the slot from MINEKUBE_DEV_SLOT.
    const others = slot === 0 ? "" : ` Other mk commands reach this slot with MINEKUBE_DEV_SLOT=${slot}.`;
    yield* Console.log(`Starting Minestom ${version} in ${directory} on port ${port}${joins}`);
    yield* Console.log(`Dev slot ${slot}: join ${localJoin(port)} (or mk client); devtools ${localUrl(addresses.devtools)}.${others}`);
  }
  // A development instance, in online mode once public (publish): every player sees the notices, the developer is an operator.
  const environment = yield* developmentEnvironment(options.api, { onlineMode: Option.isSome(options.join), host: localServer });
  const command = (io: "inherit" | "pipe") =>
    ChildProcess.make(options.java, [devServerMarker(directory), "-Xms256M", "-Xmx2G", nativeAccess, minestomAcceptsTransfers, "-cp", Array.join(classPath, process.platform === "win32" ? ";" : ":"), "com.minekube.minestom.Launcher"], {
      cwd: directory, stdin: options.console ? "inherit" : "ignore", stdout: io, stderr: io, detached: false, forceKillAfter: stopWithin, env: { ...environment, ...deployed.env, ...profiler }, extendEnv: true,
    });
  if (options.console) {
    return {
      run: Effect.scoped(Effect.gen(function* () {
        const handle = yield* spawner.spawn(command("inherit"));
        yield* notePid({ directory, pid: handle.pid });
        return yield* handle.exitCode;
      })),
    };
  }
  // Minestom writes no log of its own: mk keeps its output, as Paper keeps logs/latest.log.
  const fs = yield* FileSystem.FileSystem;
  const log = path.join(directory, "logs/latest.log");
  yield* fs.makeDirectory(path.dirname(log), { recursive: true });
  yield* Console.log(`The Minestom dev server starts on ${localJoin(port)}${joins}; its log: ${log}`);
  return { run: logged({ command: command("pipe"), log, pidIn: directory }) };
});

/**
 * Runs `command` with its output in the file `log`, until it exits, and gives its exit code once the log holds all
 * of its output.
 */
export const logged = ({ command, log, pidIn }: { readonly command: ChildProcess.Command; readonly log: string; readonly pidIn?: string }) =>
  Effect.scoped(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(command);
    if (pidIn !== undefined) yield* notePid({ directory: pidIn, pid: handle.pid });
    const [, code] = yield* Effect.all([Stream.run(handle.all, fs.sink(log)), handle.exitCode], { concurrency: 2 });
    return code;
  }));

/** Reads a server.properties file into key/value pairs. */
export const readProperties = Effect.fn("readProperties")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(directory, "server.properties"));
  // Java ends each line with \r\n on Windows, which must not end up in a value (the RCON password).
  const settings = Array.filter(String.split(text, /\r?\n/), (line) => String.includes(line, "=") && !String.startsWith(line, "#"));
  // The key ends at the first `=`; the value keeps any later one.
  return new Map(Array.map(settings, (line) => {
    const [key, ...value] = String.split(line, "=");
    return [key, Array.join(value, "=")] as const;
  }));
});
