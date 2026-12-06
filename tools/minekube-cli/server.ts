import { Console, Data, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { defaultNetwork, defaultServer } from "./dev.ts";
import { checkout, javaExecutable, runtimeJar, versions } from "./installation.ts";
import { devtools } from "./devtools.ts";
import { admit, api, instanceId, localRegistry, refused, registryFlag, spawnLogged } from "./registry.ts";
import { buildRelay, irohRelay, relayCommandLine } from "./relay.ts";

class ServerSetupFailed extends Data.TaggedError("ServerSetupFailed")<{ readonly message: string }> {}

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

const properties = (options: PaperOptions, rconPassword: string) => [
  `server-port=${options.port}`,
  `server-ip=${options.host ?? ""}`,
  "online-mode=false",
  "gamemode=creative",
  "level-type=minecraft\\:flat",
  `generator-settings=${JSON.stringify({ layers: [{ block: "minecraft:bedrock", height: 1 }, { block: "minecraft:dirt", height: 2 }, { block: "minecraft:grass_block", height: 1 }], biome: "minecraft:plains" })}`,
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
].join("\n");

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
  const bytes = new Uint8Array(yield* client.get(file.url).pipe(Effect.flatMap((response) => response.arrayBuffer)));
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  if (sha256 !== file.checksums.sha256) {
    return yield* new ServerSetupFailed({ message: `Checksum mismatch for ${file.name}` });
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
  const bytes = new Uint8Array(yield* client.get(plugin.url).pipe(Effect.flatMap((response) => response.arrayBuffer)));
  if ((yield* digest.digestHex(Digest.sha512, bytes)) !== plugin.sha512) {
    return yield* new ServerSetupFailed({ message: `Checksum mismatch for ${plugin.name}` });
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
  if (!eula) return yield* new ServerSetupFailed({ message: `Pass --accept-eula to accept the Minecraft EULA for ${directory}.` });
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
  if (!(yield* fs.exists(propertiesFile))) yield* fs.writeFileString(propertiesFile, properties(options, crypto.randomUUID()));
  else yield* fs.writeFileString(propertiesFile, setLine(yield* fs.readFileString(propertiesFile), "server-ip=", options.host ?? ""));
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
  return path.join(jars, yield* download(yield* pinnedPaper, jars));
});

/** Sets the line starting with `prefix` (a key and its separator) to `value`, or adds it. */
const setLine = (text: string, prefix: string, value: string) => {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.startsWith(prefix));
  if (index === -1) lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, prefix + value);
  else lines[index] = prefix + value;
  return lines.join("\n");
};

/**
 * The local network `mk server --network` runs: a relay where players join, in front of Velocity and two
 * Paper servers, each with its runtime and a connector, each listening on loopback only. Velocity finds the
 * servers by their labels through the registry.
 */
export const network = {
  name: "dev",
  /** `port` is where players join the proxy: the relay. Velocity itself listens on `bind`, on loopback. */
  proxy: { name: "velocity", port: 25577, bind: 25578 },
  servers: [
    { name: "lobby", port: 25580, rconPort: 25590, labels: { stage: "lobby" } },
    { name: "arena", port: 25581, rconPort: 25591, labels: { game: "arena" } },
  ],
} as const;

const selectorOf = (labels: Record<string, string>) => Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(",");

const velocityConfig = (secretFile: string) => [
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
  ...network.servers.map(({ name, port }) => `${name} = "127.0.0.1:${port}"`),
  `try = ["${network.servers[0].name}"]`,
  "",
  "[forced-hosts]",
  "",
].join("\n");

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
  const proxy = path.join(root, network.proxy.name);
  yield* fs.makeDirectory(path.join(proxy, "plugins"), { recursive: true });
  const secretFile = path.join(proxy, "forwarding.secret");
  if (!(yield* fs.exists(secretFile))) yield* fs.writeFileString(secretFile, crypto.randomUUID());
  const secret = (yield* fs.readFileString(secretFile)).trim();
  const configFile = path.join(proxy, "velocity.toml");
  if (!(yield* fs.exists(configFile))) yield* fs.writeFileString(configFile, velocityConfig("forwarding.secret"));
  else yield* fs.writeFileString(configFile, setLine(yield* fs.readFileString(configFile), "bind = ", `"127.0.0.1:${network.proxy.bind}"`));

  // The registry, then the relay, which announces itself there; then each instance's key, put into the network.
  const registry = yield* localRegistry(path.join(root, "registry.log"));
  const relayBinary = yield* buildRelay;
  const relayDirectory = path.join(root, "relay");
  yield* fs.makeDirectory(relayDirectory, { recursive: true });
  const relay = yield* relayCommandLine({ listen: `127.0.0.1:${network.proxy.port}`, registry, defaultNetwork: Option.some(network.name) }, relayDirectory);
  yield* Console.log(`Starting the relay on 127.0.0.1:${network.proxy.port}; log in ${path.join(relayDirectory, "relay.log")}`);
  yield* spawnLogged("The relay", ChildProcess.make(relayBinary, relay.args, { cwd: relayDirectory, env: relay.env, extendEnv: true }), path.join(relayDirectory, "relay.log"));
  const connect = Effect.fn("connect")(function* (plugin: string, config: { readonly labels: Record<string, string>; readonly servers?: Record<string, string> }) {
    yield* fs.makeDirectory(plugin, { recursive: true });
    yield* admit(registry, yield* instanceId(path.join(plugin, "instance.key")), network.name);
    const json = { relays: [irohRelay.url], directory: { registry }, ...config };
    yield* fs.writeFileString(path.join(plugin, "connector.json"), `${JSON.stringify(json, null, 2)}\n`);
  });
  yield* connect(path.join(proxy, "plugins/minekube-network"), {
    labels: { "minekube.com/entry": "true" },
    servers: Object.fromEntries(network.servers.map(({ name, labels }) => [name, selectorOf(labels)])),
  });
  for (const server of network.servers) yield* connect(path.join(root, server.name, "plugins/MinekubeGames"), { labels: server.labels });

  const paperRuntime = yield* runtimeJar("paper-runtime");
  const velocityRuntime = yield* runtimeJar("velocity-runtime");
  yield* fs.copyFile(velocityRuntime, path.join(proxy, "plugins/minekube-velocity-runtime.jar"));
  const velocityJar = yield* download(yield* pinnedVelocity, proxy);
  const plugins = yield* Effect.forEach(backendPlugins, (plugin) => downloadPlugin(plugin, path.join(root, "plugins")));

  for (const server of network.servers) {
    const directory = path.join(root, server.name);
    const jar = yield* preparePaper(directory, { ...server, motd: `Minekube network ${server.name}`, forwardingSecret: secret, host: "127.0.0.1" }, paperRuntime, eula, root);
    for (const plugin of plugins) yield* fs.copyFile(plugin, path.join(directory, "plugins", path.basename(plugin)));
    yield* Console.log(`Starting ${server.name} (Paper) in ${directory} on 127.0.0.1:${server.port}, RCON ${server.rconPort}; log in logs/latest.log`);
    yield* Effect.forkScoped(spawner.exitCode(ChildProcess.make(java, ["-Xms256M", "-Xmx512M", nativeAccess, "-jar", jar, "--nogui"], {
      cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    })).pipe(Effect.tap((code) => Console.error(`${server.name} exited with code ${code}`))));
  }

  yield* Effect.forkScoped(devtools([
    { label: "velocity", root: path.join(proxy, "plugins/minekube-network/recordings") },
    ...network.servers.map(({ name }) => ({ label: name, root: path.join(root, name, "plugins/MinekubeGames/recordings") })),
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
  return host.startsWith("registry.") ? host.slice("registry.".length) : undefined;
};

/**
 * Makes the dev server in `directory` public in `network`, or private again without one. Public: its key is put into
 * the network (as its owner, `mk login`), its connector dials out to the relay, and it runs in online mode, as anyone
 * can reach it. Private: no connector, offline mode, `localhost` only. Returns the address players join at.
 */
const publish = Effect.fn("publish")(function* (directory: string, network: Option.Option<string>, registry: string, relay: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const plugin = path.join(directory, "plugins/MinekubeGames");
  const connectorFile = path.join(plugin, "connector.json");
  // The invite the connector joins with: used once, then the key is in the network.
  const inviteFile = path.resolve(plugin, "network-invite");
  const propertiesFile = path.join(directory, "server.properties");
  const online = (on: boolean) =>
    Effect.flatMap(fs.readFileString(propertiesFile), (text) => fs.writeFileString(propertiesFile, setLine(text, "online-mode=", String(on))));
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
  const relayUrl = Option.isSome(relay) ? relay.value : domain === undefined ? irohRelay.url : `https://relay.${domain}/`;
  // An invite, as for any server: an owner cannot put a key into a network by itself.
  const invite = yield* refused((yield* api(registry)).admin.invite({ payload: { network: network.value } }));
  yield* fs.makeDirectory(plugin, { recursive: true });
  yield* fs.writeFileString(inviteFile, invite.token, { mode: 0o600 });
  const connector = {
    relays: [relayUrl],
    directory: { registry },
    join: { network: network.value, token: inviteFile },
    labels: { "minekube.com/entry": "true" },
  };
  yield* fs.writeFileString(connectorFile, `${JSON.stringify(connector, null, 2)}\n`);
  yield* online(true);
  return domain === undefined ? `${network.value} (through the relay at ${relayUrl})` : `${network.value}.${domain}`;
});

export const serverCommand = Command.make("server", {
  server: Flag.String("server").pipe(Flag.optional, Flag.withDescription(
    "Server directory. Defaults to `server` in the Minekube home: ~/.minekube (MINEKUBE_HOME), or .dev in a Minekube checkout.",
  )),
  java: Flag.String("java").pipe(Flag.optional, Flag.withDescription(
    "Java executable. Defaults to the pinned Oracle GraalVM, downloaded once into the Minekube home (in a checkout: java from the PATH); GraalVM JIT-compiles game code.",
  )),
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription("Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for a new server.")),
  network: Flag.Boolean("network").pipe(Flag.withDefault(false), Flag.withDescription(
    `Run the dev network in the Minekube home's network directory instead (from a Minekube checkout only, for now): players join the relay on port ${network.proxy.port}, which passes them over iroh to Velocity ` +
      `with the Minekube network runtime, in front of ${network.servers.map(({ name, port }) => `${name} (${port})`).join(" and ")}, Paper servers ` +
      "that only accept players through it (modern forwarding). Everything listens on loopback only; the registry runs in workerd (`mk registry`).",
  )),
  join: Flag.String("join").pipe(Flag.optional, Flag.withDescription(
    "Make the dev server public in a network you own (mk login, mk network create): players join <network>.<domain> through Minekube's relay, without an open port. " +
      "It runs in online mode then, as anyone can reach it. Without it the server is private again.",
  )),
  registry: registryFlag,
  relay: Flag.String("relay").pipe(Flag.optional, Flag.withDescription("The relay's iroh URL for --join. Defaults to https://relay.<domain>/ for the registry registry.<domain>.")),
}, ({ server, java: javaFlag, eula, network, join, registry, relay }) =>
  Effect.gen(function* () {
    if (network) return yield* runNetwork(javaFlag, eula);
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer;
    const java = yield* javaExecutable(javaFlag);
    const runtime = yield* runtimeJar("paper-runtime");
    const jar = yield* preparePaper(directory, { port: 25569, rconPort: 25575, motd: "Minekube Games dev server" }, runtime, eula);
    const address = yield* publish(directory, join, registry, relay);

    yield* Effect.forkScoped(devtools(
      [{ label: "server", root: path.join(directory, "plugins/MinekubeGames/recordings") }],
      path.join(directory, "../clients"),
    ));
    yield* Console.log(`Starting ${path.basename(jar)} in ${directory} on port 25569${address === undefined ? "" : `; players join ${address}`}`);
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
  return new Map(text.split("\n").filter((line) => line.includes("=") && !line.startsWith("#")).map((line) => {
    const index = line.indexOf("=");
    return [line.slice(0, index), line.slice(index + 1)] as const;
  }));
});
