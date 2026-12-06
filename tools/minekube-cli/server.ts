import { registryOf, supportedForDev } from "@minekube/vite/Config";
import { Array, Config, Console, Effect, FileSystem, Option, Path, Record, Schema, String } from "effect";
import { Command, Flag } from "effect/cli";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { defaultNetwork, defaultServer } from "./dev.ts";
import { checkout, javaExecutable, portOffset, runtimeJar, versions } from "./installation.ts";
import { devtools } from "./devtools.ts";
import * as Project from "./project.ts";
import { admit, api, defaultRegistry, instanceId, localRegistry, refused, spawnLogged } from "./registry.ts";
import { buildRelay, irohRelayOf, relayCommandLine } from "./relay.ts";

class ServerSetupFailed extends Schema.TaggedError<ServerSetupFailed, { readonly brand: unique symbol }>()("ServerSetupFailed", { message: Schema.String }) {}

/** JSON as people read it, for the files a server and its connector read. */
const PrettyJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });

type Labels = { readonly [key: string]: string };

/** A flat world: bedrock, two layers of dirt and grass on top, in plains. */
const flatWorld = `{"layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:dirt","height":2},{"block":"minecraft:grass_block","height":1}],"biome":"minecraft:plains"}`;

const Build = Schema.Struct({
  id: Schema.Finite,
  downloads: Schema.Struct({
    "server:default": Schema.Struct({
      name: Schema.String,
      url: Schema.String,
      checksums: Schema.Struct({ sha256: Schema.String }),
    }),
  }),
});

interface PaperOptions {
  readonly port: number;
  readonly rconPort: number;
  readonly motd: string;
  /** The Velocity forwarding secret, for a backend that accepts players only through the network's proxy. */
  readonly forwardingSecret?: string;
  /** The only address it listens on, if not every one. */
  readonly host?: string;
}

const properties = (options: PaperOptions, rconPassword: string) => Array.join([
  `server-port=${options.port}`,
  `server-ip=${options.host ?? ""}`,
  "online-mode=false",
  "gamemode=creative",
  "level-type=minecraft\\:flat",
  `generator-settings=${flatWorld}`,
  "generate-structures=false",
  "spawn-protection=0",
  // New Paper servers turn the allowlist on; dev players join as offline players of any name.
  "white-list=false",
  `motd=${options.motd}`,
  // Local console access for tests and tools; the password is new for every server.
  "enable-rcon=true",
  `rcon.port=${options.rconPort}`,
  `rcon.password=${rconPassword}`,
  "",
], "\n");

/** The Paper build the dev servers run: pinned once in `apps/paper-runtime/gradle.properties`, and in a release's manifest. */
const pinnedPaper = Effect.map(versions, ({ paper }) => ({ project: "paper", ...paper }));

/** The Velocity build the dev network runs: pinned once in `apps/velocity-runtime/gradle.properties`, and in a release's manifest. */
const pinnedVelocity = Effect.map(versions, ({ velocity }) => ({ project: "velocity", ...velocity }));

interface Pinned {
  readonly project: string;
  readonly version: string;
  readonly build: string;
}

/** Downloads a PaperMC project's pinned build into `directory` unless it is there, and returns the jar's name. */
const download = Effect.fn("download")(function* (pinned: Pinned, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const jarName = `${pinned.project}-${pinned.version}-${pinned.build}.jar`;
  const destination = path.join(directory, jarName);
  if (yield* fs.exists(destination)) return jarName;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
  const build = yield* client.get(`https://fill.papermc.io/v3/projects/${pinned.project}/versions/${pinned.version}/builds/${pinned.build}`).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Build)),
  );
  const file = build.downloads["server:default"];
  yield* Console.log(`Downloading ${pinned.project} ${pinned.version} build ${build.id}`);
  const body = yield* client.get(file.url).pipe(Effect.flatMap((response) => response.arrayBuffer));
  const bytes = new Uint8Array(body);
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  if (sha256 !== file.checksums.sha256) {
    return yield* ServerSetupFailed.make({ message: `Checksum mismatch for ${file.name}` });
  }
  yield* fs.writeFile(destination, bytes);
  return jarName;
});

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
  if (!eula) return yield* ServerSetupFailed.make({ message: `Pass --accept-eula to accept the Minecraft EULA for ${directory}.` });
  yield* fs.writeFileString(eulaFile, "eula=true\n");
});

/**
 * Sets up a Paper server with the Minekube runtime in `directory` and returns the path of the jar to start,
 * downloaded into `jars` (the server's own directory unless servers share it).
 */
const preparePaper = Effect.fn("preparePaper")(function* (directory: string, options: PaperOptions, runtimeJar: string, eula: boolean, jars = directory) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(directory, "plugins"), { recursive: true });
  yield* acceptEula(directory, eula);
  const propertiesFile = path.join(directory, "server.properties");
  if (yield* fs.exists(propertiesFile)) {
    const current = yield* fs.readFileString(propertiesFile);
    const ports = setLine(setLine(current, "server-port=", `${options.port}`), "rcon.port=", `${options.rconPort}`);
    yield* fs.writeFileString(propertiesFile, setLine(ports, "server-ip=", options.host ?? ""));
  } else {
    const random = yield* SecureRandom.SecureRandom;
    const rconPassword = yield* random.uuidV4();
    yield* fs.writeFileString(propertiesFile, properties(options, rconPassword));
  }
  if (options.forwardingSecret !== undefined) {
    // Paper fills in every other setting; this one makes it accept players only through the proxy.
    const paperGlobal = path.join(directory, "config/paper-global.yml");
    if (!(yield* fs.exists(paperGlobal))) {
      yield* fs.makeDirectory(path.dirname(paperGlobal), { recursive: true });
      yield* fs.writeFileString(paperGlobal, `proxies:\n  velocity:\n    enabled: true\n    online-mode: false\n    secret: '${options.forwardingSecret}'\n`);
    }
  }
  yield* fs.copyFile(runtimeJar, path.join(directory, "plugins/minekube-paper-runtime.jar"));
  // A new pin downloads its jar; the world upgrades on the next start.
  const paper = yield* pinnedPaper;
  const jar = yield* download(paper, jars);
  return path.join(jars, jar);
});

/** Sets the line starting with `prefix` (a key and its separator) to `value`, or adds it. */
const setLine = (text: string, prefix: string, value: string) => {
  const lines = String.split(text, "\n");
  const index = Array.findFirstIndex(lines, String.startsWith(prefix));
  if (Option.isNone(index)) lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, prefix + value);
  else lines[index.value] = prefix + value;
  return Array.join(lines, "\n");
};

/**
 * The local network `mk server --network` runs: a relay where players join, in front of Velocity and two
 * Paper servers, each with its runtime and a connector, each listening on loopback only. Velocity finds the
 * servers by their labels through the registry.
 */
const networkAt = (offset: number) => ({
  name: "dev",
  /** `port` is where players join the proxy: the relay. Velocity itself listens on `bind`, on loopback. */
  proxy: { name: "velocity", port: 25577 + offset, bind: 25578 + offset },
  servers: [
    { name: "lobby", port: 25580 + offset, rconPort: 25590 + offset, labels: { stage: "lobby" } },
    { name: "arena", port: 25581 + offset, rconPort: 25591 + offset, labels: { game: "arena" } },
  ],
  /** The local registry it uses, and the devtools its recordings go to. */
  registryPort: 4776 + offset,
  devtoolsPort: 4774 + offset,
} as const);

/** The dev network on this machine, its ports moved by MINEKUBE_PORT_OFFSET. */
export const devNetwork = Effect.map(portOffset, networkAt);

const selectorOf = (labels: Labels) => Array.join(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), ",");

/**
 * Every player of the dev network comes from this machine, so Velocity's login limit per address (3 s by default)
 * would turn away a second player who joins within 3 s of the first. It does so quietly: Velocity logs nothing,
 * and the relay and the connector only see the stream end.
 */
const loginLimit = [
  "[advanced]",
  "# Off: every player comes from this machine, and a limit per address turns away the second of two who join within 3 s.",
  "login-ratelimit = 0",
] as const;

const velocityConfig = (network: ReturnType<typeof networkAt>, secretFile: string) => Array.join([
  "# Written by `mk server --network` for local development.",
  `config-version = "2.9"`,
  `bind = "127.0.0.1:${network.proxy.bind}"`,
  `motd = "Minekube network dev proxy"`,
  "online-mode = false",
  "force-key-authentication = false",
  `player-info-forwarding-mode = "modern"`,
  `forwarding-secret-file = "${secretFile}"`,
  "",
  "[servers]",
  "# The connector registers each again at the port it picks the server by label at (connector.json).",
  ...Array.map(network.servers, ({ name, port }) => `${name} = "127.0.0.1:${port}"`),
  `try = ["${network.servers[0].name}"]`,
  "",
  "[forced-hosts]",
  "",
  ...loginLimit,
  "",
], "\n");

/** `velocity.toml` as an earlier run left it, with what the dev network needs set again. */
const updateVelocityConfig = (text: string, network: ReturnType<typeof networkAt>) => {
  const bound = setLine(text, "bind = ", `"127.0.0.1:${network.proxy.bind}"`);
  if (String.includes(bound, "\nlogin-ratelimit = ")) return setLine(bound, "login-ratelimit = ", "0");
  if (String.includes(bound, "\n[advanced]\n")) return String.replace(bound, "\n[advanced]\n", `\n[advanced]\n${loginLimit[2]}\n`);
  return `${String.trimEnd(bound)}\n\n${Array.join(loginLimit, "\n")}\n`;
};

/** The connector calls its Rust library through FFM; without this, the JVM warns on the first call. */
const nativeAccess = "--enable-native-access=ALL-UNNAMED";

const runNetwork = Effect.fn("runNetwork")(function* (javaFlag: Option.Option<string>, eula: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The relay and the registry are built from the checkout; a release does not carry them yet.
  yield* checkout("The dev network (`mk server --network`)");
  const java = yield* javaExecutable(javaFlag);
  const root = yield* defaultNetwork;
  const network = yield* devNetwork;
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
  if (yield* fs.exists(configFile)) {
    const config = yield* fs.readFileString(configFile);
    yield* fs.writeFileString(configFile, updateVelocityConfig(config, network));
  } else {
    yield* fs.writeFileString(configFile, velocityConfig(network, "forwarding.secret"));
  }

  // The registry, then the relay, which announces itself there; then each instance's key, put into the network.
  const registry = yield* localRegistry(path.join(root, "registry.log"), network.registryPort);
  const irohRelay = yield* irohRelayOf;
  const relayBinary = yield* buildRelay;
  const relayDirectory = path.join(root, "relay");
  yield* fs.makeDirectory(relayDirectory, { recursive: true });
  const relay = yield* relayCommandLine({ listen: `127.0.0.1:${network.proxy.port}`, registry, defaultNetwork: Option.some(network.name) }, relayDirectory);
  yield* Console.log(`Starting the relay on 127.0.0.1:${network.proxy.port}; log in ${path.join(relayDirectory, "relay.log")}`);
  yield* spawnLogged("The relay", ChildProcess.make(relayBinary, relay.args, { cwd: relayDirectory, env: relay.env, extendEnv: true }), path.join(relayDirectory, "relay.log"));
  const connect = Effect.fn("connect")(function* (plugin: string, config: { readonly labels: Labels; readonly servers?: Labels }) {
    yield* fs.makeDirectory(plugin, { recursive: true });
    const id = yield* instanceId(path.join(plugin, "instance.key"));
    yield* admit(registry, id, network.name);
    const json = yield* Schema.encodeEffect(PrettyJson)({ relays: [irohRelay.url], directory: { registry }, ...config });
    yield* fs.writeFileString(path.join(plugin, "connector.json"), `${json}\n`);
  });
  yield* connect(path.join(proxy, "plugins/minekube"), {
    labels: { "minekube.com/entry": "true" },
    servers: Record.fromEntries(Array.map(network.servers, ({ name, labels }) => [name, selectorOf(labels)] as const)),
  });
  for (const server of network.servers) yield* connect(path.join(root, server.name, "plugins/Minekube"), { labels: server.labels });

  const paperRuntime = yield* runtimeJar("paper-runtime");
  const velocityRuntime = yield* runtimeJar("velocity-runtime");
  yield* fs.copyFile(velocityRuntime, path.join(proxy, "plugins/minekube-velocity-runtime.jar"));
  const velocity = yield* pinnedVelocity;
  const velocityJar = yield* download(velocity, proxy);
  const plugins = yield* Effect.forEach(backendPlugins, (plugin) => downloadPlugin(plugin, path.join(root, "plugins")), { concurrency: 1 });

  for (const server of network.servers) {
    const directory = path.join(root, server.name);
    const jar = yield* preparePaper(directory, { ...server, motd: `Minekube network ${server.name}`, forwardingSecret: secret, host: "127.0.0.1" }, paperRuntime, eula, root);
    for (const plugin of plugins) yield* fs.copyFile(plugin, path.join(directory, "plugins", path.basename(plugin)));
    yield* Console.log(`Starting ${server.name} (Paper) in ${directory} on 127.0.0.1:${server.port}, RCON ${server.rconPort}; log in logs/latest.log`);
    yield* Effect.forkScoped(spawner.exitCode(ChildProcess.make(java, ["-Xms256M", "-Xmx512M", nativeAccess, "-jar", jar, "--nogui"], {
      cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })).pipe(Effect.tap((code) => Console.error(`${server.name} exited with code ${code}`))));
  }

  yield* Effect.forkScoped(devtools(network.devtoolsPort, [
    { label: "velocity", root: path.join(proxy, "plugins/minekube/recordings") },
    ...Array.map(network.servers, ({ name }) => ({ label: name, root: path.join(root, name, "plugins/Minekube/recordings") })),
  ]));
  yield* Console.log(`Starting Velocity in ${proxy} on 127.0.0.1:${network.proxy.bind}; join localhost:${network.proxy.port} (the relay)`);
  // The proxy owns the console; stopping it (`end`) stops the network.
  yield* spawner.exitCode(ChildProcess.make(java, ["-Xms128M", "-Xmx512M", nativeAccess, "-jar", velocityJar], {
    cwd: proxy, stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }));
});

/** The domain networks of `registry` are reached under: `<domain>` for `registry.<domain>`. */
const domainOf = (registry: string) => {
  const host = new URL(registry).hostname;
  return String.startsWith(host, "registry.") ? String.slice(host, "registry.".length) : undefined;
};

/**
 * Makes the dev server in `directory` public in `network`, or private again without one. Public: its key is put into
 * the network (as its owner, `mk login`), its connector dials out to the relay, and it runs in online mode, as anyone
 * can reach it. Private: no connector, offline mode, `localhost` only. Returns the address players join at.
 */
const publish = Effect.fn("publish")(function* (directory: string, network: Option.Option<string>, registry: string, relay: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugin = path.join(directory, "plugins/Minekube");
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
  const domain = domainOf(registry);
  const relayUrl = Option.isSome(relay) ? relay.value : domain === undefined ? (yield* irohRelayOf).url : `https://relay.${domain}/`;
  // An invite, as for any server: an owner cannot put a key into a network by itself.
  const client = yield* api(registry);
  const invite = yield* refused(client.admin.invite({ payload: { network: network.value } }));
  yield* fs.makeDirectory(plugin, { recursive: true });
  yield* fs.writeFileString(inviteFile, invite.token, { mode: 0o600 });
  const connector = yield* Schema.encodeEffect(PrettyJson)({
    relays: [relayUrl],
    directory: { registry },
    join: { network: network.value, token: inviteFile },
    labels: { "minekube.com/entry": "true" },
  });
  yield* fs.writeFileString(connectorFile, `${connector}\n`);
  yield* online(true);
  return domain === undefined ? `${network.value} (through the relay at ${relayUrl})` : `${network.value}.${domain}`;
});

/** The ports without MINEKUBE_PORT_OFFSET, for the help. */
const defaults = networkAt(0);

export const serverCommand = Command.make("server", {
  server: Flag.String("server").pipe(Flag.optional, Flag.withDescription(
    "Server directory. Defaults to `server` in the Minekube home: ~/.minekube (MINEKUBE_HOME), or .dev in a Minekube checkout.",
  )),
  java: Flag.String("java").pipe(Flag.optional, Flag.withDescription(
    "Java executable. Defaults to the pinned Oracle GraalVM, downloaded once into the Minekube home (in a checkout: java from the PATH); GraalVM JIT-compiles game code.",
  )),
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription("Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for a new server.")),
  network: Flag.Boolean("network").pipe(Flag.withDefault(false), Flag.withDescription(
    `Run the dev network in the Minekube home's network directory instead (from a Minekube checkout only, for now): players join the relay on port ${defaults.proxy.port}, which passes them over iroh to Velocity ` +
      `with the Minekube plugin, in front of ${Array.join(Array.map(defaults.servers, ({ name, port }) => `${name} (${port})`), " and ")}, Paper servers ` +
      "that only accept players through it (modern forwarding). Everything listens on loopback only; the registry runs in workerd (`mk registry`). MINEKUBE_PORT_OFFSET moves every port.",
  )),
  join: Flag.String("join").pipe(Flag.optional, Flag.withDescription(
    "Make the dev server public in a network you own (mk login, mk network create): players join <network>.<domain> through the network's relay, without an open port. " +
      "It runs in online mode then, as anyone can reach it. Defaults to dev.join in the vite.config.ts of the current directory; without either the server is private again.",
  )),
  registry: Flag.String("registry").pipe(
    Flag.withFallbackConfig(Config.String("MINEKUBE_REGISTRY")),
    Flag.optional,
    Flag.withDescription("The registry's URL for --join; or MINEKUBE_REGISTRY. Defaults to the registry the current directory's vite.config.ts names, else the local one."),
  ),
  relay: Flag.String("relay").pipe(Flag.optional, Flag.withDescription("The relay's iroh URL for --join. Defaults to https://relay.<domain>/ for the registry registry.<domain>.")),
}, ({ server, java: javaFlag, eula, network, join: joinFlag, registry: registryFlag, relay }) =>
  Effect.gen(function* () {
    if (network) return yield* runNetwork(javaFlag, eula);
    const path = yield* Path.Path;
    // A project here says where its dev server is public (dev.join) and at which registry, as --join and --registry do.
    const project = yield* Project.configIfAny(path.resolve("."));
    if (Option.isSome(project)) yield* supportedForDev(project.value);
    const join = Option.orElse(joinFlag, () => Option.flatMapNullishOr(project, (config) => config.dev?.join));
    const registry = Option.match(project, { onNone: () => Option.getOrElse(registryFlag, () => defaultRegistry), onSome: registryOf(registryFlag) });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer;
    const java = yield* javaExecutable(javaFlag);
    const runtime = yield* runtimeJar("paper-runtime");
    const offset = yield* portOffset;
    const port = 25569 + offset;
    const jar = yield* preparePaper(directory, { port, rconPort: 25575 + offset, motd: "Minekube Games dev server" }, runtime, eula);
    const address = yield* publish(directory, join, registry, relay);

    yield* Effect.forkScoped(devtools(
      4774 + offset,
      [{ label: "server", root: path.join(directory, "plugins/Minekube/recordings") }],
      path.join(directory, "../clients"),
    ));
    yield* Console.log(`Starting ${path.basename(jar)} in ${directory} on port ${port}${address === undefined ? "" : `; players join ${address}`}`);
    yield* spawner.exitCode(ChildProcess.make(java, ["-Xms512M", "-Xmx2G", nativeAccess, "-jar", jar, "--nogui"], {
      cwd: directory, stdin: "inherit", stdout: "inherit", stderr: "inherit",
    }));
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Set up and run the single local Paper dev server (or with --network, the dev network) with the Minekube runtimes and the Effect UI devtools."));

/** Reads a server.properties file into key/value pairs. */
export const readProperties = Effect.fn("readProperties")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(directory, "server.properties"));
  const settings = Array.filter(String.split(text, "\n"), (line) => String.includes(line, "=") && !String.startsWith(line, "#"));
  // The key ends at the first `=`; the value keeps any later one.
  return new Map(Array.map(settings, (line) => {
    const [key, ...value] = String.split(line, "=");
    return [key, Array.join(value, "=")] as const;
  }));
});
