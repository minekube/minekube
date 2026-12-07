import { Array, Console, Effect, FileSystem, Option, Path, Record, Schedule, Schema, Stream, String } from "effect";
import { Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { defaults, devDirectoriesIn } from "@minekube/vite/DevSlot";
import { Api, type ClientEvent } from "./api.ts";
import { defaultServer } from "./dev.ts";
import { rcon } from "./rcon.ts";
import { rconOf, readProperties } from "./server.ts";
import { home, javaExecutable, runtimeJar, slotDefault, versions } from "./installation.ts";
import { shownDefault } from "./help.ts";

/**
 * Provisions and runs a Minecraft client with Fabric and the Minekube client runtime, for testing
 * games from a player's view, or any other Minecraft version as Mojang ships it, the way a launcher
 * installs it. Everything comes from Mojang's and Fabric's own metadata, verified by checksum and
 * cached in `minecraft` in the Minekube home; each client gets its own game directory in its `clients`.
 */

class ClientSetupFailed extends Schema.TaggedError<ClientSetupFailed, { readonly brand: unique symbol }>()("ClientSetupFailed", { message: Schema.String }) {}

const Download = Schema.Struct({ url: Schema.String, sha1: Schema.String });
const Rule = Schema.Struct({
  action: Schema.Literals(["allow", "disallow"]),
  os: Schema.optional(Schema.Struct({ name: Schema.optional(Schema.String), arch: Schema.optional(Schema.String) })),
  features: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const Argument = Schema.Union([
  Schema.String,
  Schema.Struct({ rules: Schema.Array(Rule), value: Schema.Union([Schema.String, Schema.Array(Schema.String)]) }),
]);
const Manifest = Schema.Struct({ versions: Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String, sha1: Schema.String })) });
const Version = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  mainClass: Schema.String,
  downloads: Schema.Struct({ client: Download }),
  libraries: Schema.Array(Schema.Struct({
    name: Schema.String,
    downloads: Schema.Struct({ artifact: Schema.optional(Schema.Struct({ path: Schema.String, url: Schema.String, sha1: Schema.String })) }),
    rules: Schema.optional(Schema.Array(Rule)),
  })),
  arguments: Schema.Struct({ game: Schema.Array(Argument), jvm: Schema.Array(Argument) }),
  assetIndex: Schema.Struct({ id: Schema.String, url: Schema.String, sha1: Schema.String }),
});
const AssetIndex = Schema.Struct({ objects: Schema.Record(Schema.String, Schema.Struct({ hash: Schema.String })) });
const FabricProfile = Schema.Struct({
  mainClass: Schema.String,
  arguments: Schema.Struct({ game: Schema.Array(Schema.String), jvm: Schema.Array(Schema.String) }),
  libraries: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String, sha1: Schema.optional(Schema.String) })),
});

const os = process.platform === "darwin" ? "osx" : process.platform === "win32" ? "windows" : "linux";
const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x86_64" : process.arch;
const features: { readonly [name: string]: boolean } = { has_quick_plays_support: true, is_quick_play_multiplayer: true };

/** Mojang's rule semantics: rules allow only when the last matching rule allows. */
const allowed = (rules: ReadonlyArray<typeof Rule.Type> | undefined) => {
  if (rules === undefined) return true;
  let result = false;
  for (const rule of rules) {
    const osMatches = rule.os === undefined || ((rule.os.name === undefined || rule.os.name === os) && (rule.os.arch === undefined || rule.os.arch === arch));
    const featuresMatch = rule.features === undefined || Array.every(Record.toEntries(rule.features), ([name, value]) => (features[name] ?? false) === value);
    if (osMatches && featuresMatch) result = rule.action === "allow";
  }
  return result;
};

type Values = { readonly [key: string]: string };

/** `arg` with each `${key}` replaced by its value, or by nothing: splitting at them puts each key at an odd index. */
const substitute = (arg: string, values: Values) =>
  Array.join(Array.map(String.split(arg, /\$\{(\w+)\}/), (part, index) => index % 2 === 0 ? part : values[part] ?? ""), "");

const expand = (args: ReadonlyArray<typeof Argument.Type>, values: Values) =>
  Array.map(
    Array.flatMap(args, (arg) => typeof arg === "string" ? [arg] : allowed(arg.rules) ? (typeof arg.value === "string" ? [arg.value] : [...arg.value]) : []),
    (arg) => substitute(arg, values),
  );

const hasClassifier = (classifier: string | undefined): classifier is string => classifier !== undefined && classifier !== "";

/** `group:artifact:version[:classifier]` as a Maven repository path. */
const mavenPath = (name: string) => {
  const [group, artifact, version, classifier] = String.split(name, ":");
  return `${String.replaceAll(group, ".", "/")}/${artifact}/${version}/${artifact}-${version}${hasClassifier(classifier) ? `-${classifier}` : ""}.jar`;
};
/** The coordinates without the version, so a Fabric library replaces Mojang's copy of the same one. */
const libraryKey = (name: string) => {
  const [group, artifact, , classifier] = String.split(name, ":");
  return `${group}:${artifact}${hasClassifier(classifier) ? `:${classifier}` : ""}`;
};

/** The UUID offline-mode servers give a name, so the client and server agree on the player. */
const offlineUuid = (name: string) => {
  const hash = new Bun.CryptoHasher("md5").update(`OfflinePlayer:${name}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return `${String.slice(hex, 0, 8)}-${String.slice(hex, 8, 12)}-${String.slice(hex, 12, 16)}-${String.slice(hex, 16, 20)}-${String.slice(hex, 20)}`;
};

// A client for automated play: no sound, no onboarding, no pause when the window is in the background.
const automation = Array.join([
  "onboardAccessibility:false",
  "pauseOnLostFocus:false",
  "skipMultiplayerWarning:true",
  "joinedFirstServer:true",
  "tutorialStep:none",
  "narrator:0",
  "renderDistance:4",
  "simulationDistance:5",
  "maxFps:30",
  "soundCategory_master:0.0",
  "",
], "\n");

const fetchClient = Effect.gen(function* () {
  return (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
});

/** Downloads `url` to `file` unless a file with that SHA-1 is already there. */
const cached = Effect.fn("cached")(function* (url: string, file: string, sha1: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  if (yield* fs.exists(file)) {
    if (sha1 === undefined) return file;
    const existing = yield* fs.readFile(file);
    if ((yield* digest.digestHex(Digest.sha1, existing)) === sha1) return file;
  }
  const client = yield* fetchClient;
  const body = yield* client.get(url).pipe(Effect.flatMap((response) => response.arrayBuffer));
  const bytes = new Uint8Array(body);
  if (sha1 !== undefined && (yield* digest.digestHex(Digest.sha1, bytes)) !== sha1) {
    return yield* ClientSetupFailed.make({ message: `Checksum mismatch for ${url}` });
  }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFile(file, bytes);
  return file;
});

const json = <S extends Schema.Top>(schema: S, url: string) =>
  Effect.flatMap(fetchClient, (client) => client.get(url).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema))));

export interface ClientOptions {
  readonly name: string;
  readonly minecraft: string;
  /** The Fabric Loader to run the client with; without one it is vanilla Minecraft. */
  readonly fabricLoader?: string;
  readonly server: string;
  readonly mods: ReadonlyArray<string>;
}

/** Everything needed to start the client: the Java arguments and its game directory. */
export const prepareClient = Effect.fn("prepareClient")(function* (options: ClientOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const minekubeHome = yield* home;
  const cache = path.join(minekubeHome, "minecraft");
  const gameDir = yield* clientDirectory(options.name);

  const manifest = yield* json(Manifest, "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
  const entry = Array.findFirst(manifest.versions, (version) => version.id === options.minecraft);
  if (Option.isNone(entry)) return yield* ClientSetupFailed.make({ message: `Mojang has no Minecraft ${options.minecraft}` });
  const version = yield* json(Version, entry.value.url);
  const fabric = options.fabricLoader === undefined
    ? { mainClass: version.mainClass, arguments: { game: [], jvm: [] }, libraries: [] }
    : yield* json(FabricProfile, `https://meta.fabricmc.net/v2/versions/loader/${options.minecraft}/${options.fabricLoader}/profile/json`);

  yield* Console.log(`Preparing Minecraft ${version.id}${options.fabricLoader === undefined ? "" : ` with Fabric Loader ${options.fabricLoader}`} for ${options.name}`);
  const libraries = new Map<string, { readonly url: string; readonly file: string; readonly sha1: string | undefined }>();
  for (const library of version.libraries) {
    if (!allowed(library.rules) || library.downloads.artifact === undefined) continue;
    const artifact = library.downloads.artifact;
    libraries.set(libraryKey(library.name), { url: artifact.url, file: path.join(cache, "libraries", artifact.path), sha1: artifact.sha1 });
  }
  for (const library of fabric.libraries) {
    const file = mavenPath(library.name);
    libraries.set(libraryKey(library.name), { url: new URL(file, library.url).toString(), file: path.join(cache, "libraries", file), sha1: library.sha1 });
  }
  const jars = yield* Effect.forEach([...libraries.values()], ({ url, file, sha1 }) => cached(url, file, sha1), { concurrency: 8 });
  const clientJar = yield* cached(version.downloads.client.url, path.join(cache, "versions", version.id, `${version.id}.jar`), version.downloads.client.sha1);
  // Assets without sounds and other languages: about 17 of 490 MB, and all a client needs to play muted in English.
  const index = yield* cached(version.assetIndex.url, path.join(cache, "assets/indexes", `${version.assetIndex.id}.json`), version.assetIndex.sha1);
  const indexJson = yield* fs.readFileString(index);
  const { objects } = yield* Schema.decodeEffect(Schema.fromJsonString(AssetIndex))(indexJson).pipe(Effect.orDie);
  const needed = Array.filter(Record.toEntries(objects), ([name]) =>
    !String.endsWith(name, ".ogg") && (!String.includes(name, "/lang/") || String.endsWith(name, "/en_us.json")));
  yield* Effect.forEach(needed, ([, { hash }]) => {
    const object = `${String.slice(hash, 0, 2)}/${hash}`;
    return cached(`https://resources.download.minecraft.net/${object}`, path.join(cache, "assets/objects", object), hash);
  }, { concurrency: 8 });

  yield* fs.makeDirectory(path.join(gameDir, "mods"), { recursive: true });
  if (!(yield* fs.exists(path.join(gameDir, "options.txt")))) yield* fs.writeFileString(path.join(gameDir, "options.txt"), automation);
  for (const mod of options.mods) yield* fs.copyFile(mod, path.join(gameDir, "mods", path.basename(mod)));

  const values: Values = {
    auth_player_name: options.name,
    auth_uuid: offlineUuid(options.name),
    auth_access_token: "0",
    auth_xuid: "0",
    // An offline session; versions before 25w31a ask for its type.
    user_type: "legacy",
    clientid: "0",
    version_name: version.id,
    version_type: version.type,
    game_directory: gameDir,
    assets_root: path.join(cache, "assets"),
    assets_index_name: version.assetIndex.id,
    natives_directory: path.join(gameDir, "natives"),
    launcher_name: "minekube",
    launcher_version: "0.1.0",
    classpath: Array.join([...jars, clientJar], process.platform === "win32" ? ";" : ":"),
    quickPlayPath: path.join(gameDir, "quickplay.json"),
    quickPlayMultiplayer: options.server,
  };
  return {
    gameDir,
    args: [
      ...expand(version.arguments.jvm, values),
      ...fabric.arguments.jvm,
      fabric.mainClass,
      ...expand(version.arguments.game, values),
      ...fabric.arguments.game,
    ],
  };
});

/** A client's game directory: `clients/<name>` in the Minekube home (`clients-<slot>` past slot 0), with its logs, recordings and bundles. */
export const clientDirectory = Effect.fn("clientDirectory")(function* (name: string) {
  const path = yield* Path.Path;
  const minekubeHome = yield* home;
  // MINEKUBE_DEV_SLOT is checked when the command starts (the daemon's port), so here it names a slot.
  const { clients } = yield* Effect.orDie(devDirectoriesIn(minekubeHome));
  return path.join(clients, name);
});

export interface LaunchOptions {
  /** Offline player name; also the client's directory in `clients` in the Minekube home. */
  readonly name: string;
  /** Server to join on start, `host:port`. */
  readonly server: string;
  readonly showWindow?: boolean;
  readonly java?: string;
  /**
   * A Minecraft version to run as Mojang ships it, without Fabric and the client runtime, which is built
   * for the pinned version only. Such a client runs no bundles, and its window shows.
   */
  readonly minecraft?: string;
  /**
   * Bundles to run, by id. When given, they replace the client's installed bundles before it starts;
   * when omitted, the client keeps what is in its bundle directory.
   */
  readonly bundles?: { readonly [id: string]: string };
}

/**
 * Builds the client runtime, provisions the pinned Minecraft and Fabric versions, and starts a client
 * that joins `server`; or provisions vanilla Minecraft `minecraft`. The client runs until the Scope
 * closes, which stops it.
 */
export const launchClient = Effect.fn("launchClient")(function* (options: LaunchOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pinned = yield* versions;
  const minecraft = options.minecraft ?? pinned.minecraft;
  const client = yield* prepareClient(options.minecraft === undefined
    ? { name: options.name, server: options.server, minecraft, fabricLoader: pinned.fabricLoader, mods: [yield* runtimeJar("fabric-runtime")] }
    : { name: options.name, server: options.server, minecraft, mods: [] });
  const java = yield* javaExecutable(Option.fromUndefinedOr(options.java));
  const bundles = path.join(client.gameDir, "minekube/bundles");
  if (options.bundles !== undefined) {
    yield* fs.remove(bundles, { recursive: true, force: true });
    yield* fs.makeDirectory(bundles, { recursive: true });
    for (const [id, bundle] of Record.toEntries(options.bundles)) yield* fs.writeFileString(path.join(bundles, `${id}.js`), bundle);
  }
  // The log a caller reads is this run's: the client would archive the previous one only a few seconds into its start.
  const log = path.join(client.gameDir, "logs/latest.log");
  yield* fs.remove(log, { force: true });
  yield* Console.log(`Starting ${options.name} (Minecraft ${minecraft}), joining ${options.server}.${options.minecraft === undefined ? ` Bundles: ${bundles}` : ""}`);
  const handle = yield* spawner.spawn(ChildProcess.make(java, ["-Xmx2G", ...client.args], {
    cwd: client.gameDir, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    // Hidden: no window, no Dock icon, never the active app, and the mouse left alone (`HiddenMouseMixin`).
    env: options.showWindow === true ? {} : { MINEKUBE_HIDE_WINDOW: "1", SDL_MAC_BACKGROUND_APP: "1" }, extendEnv: true,
  }));
  return { gameDir: client.gameDir, log, handle };
});

const Json = Schema.fromJsonString(Schema.Unknown);

/** A one-line rendering of a client event for the terminal. */
const describeEvent = (event: ClientEvent): Effect.Effect<string, Schema.SchemaError> => {
  if (event._tag === "Log") return Effect.succeed(event.line);
  if (event._tag === "State") {
    return Effect.succeed(`[daemon] ${event.state}${event.exitCode === null ? "" : ` (exit code ${event.exitCode})`}${event.message === null ? "" : `: ${event.message}`}`);
  }
  const { bundle, frame } = event;
  return frame._tag === "Update"
    ? Effect.map(Schema.encodeEffect(Json)(frame.message), (message) => `[${bundle}] ${frame.path} ${message}`)
    : Effect.succeed(`[${bundle}] ${frame._tag}`);
};

/** The daemon a command's client runs in: this dev slot's (`mk daemon`) unless `--daemon` names another. */
export const daemonFlag = Flag.String("daemon").pipe(
  Flag.withDefault(slotDefault(({ daemon }) => `http://127.0.0.1:${daemon}`)),
  Flag.withMetavar("url"),
  shownDefault(`http://127.0.0.1:${defaults.daemon}, moved by MINEKUBE_DEV_SLOT`),
  Flag.withDescription("The Minekube daemon (mk daemon) that runs the client."),
);

class NotJoinedYet extends Schema.TaggedError<NotJoinedYet, { readonly brand: unique symbol }>()("NotJoinedYet", { reply: Schema.String }) {}

/**
 * Makes `name` an operator of the slot's dev server once it has joined, when `server` is that dev server: so a client
 * of `mk client` can run the game's admin commands (a `permission` of `Paper.command`) and `mk server exec` needs no
 * extra step. An offline-mode server knows a name only after its first join, so this asks every 2 seconds until then.
 */
const opOnDevServer = Effect.fn("opOnDevServer")(function* (name: string, server: string) {
  const directory = yield* defaultServer;
  const settings = yield* readProperties(directory);
  const port = settings.get("server-port");
  if (port === undefined || !Array.contains([`localhost:${port}`, `127.0.0.1:${port}`], server)) return;
  const target = yield* rconOf(directory);
  const reply = yield* rcon(target, `op ${name}`).pipe(
    Effect.filterOrFail((answer) => !String.includes("does not exist")(answer), (answer) => NotJoinedYet.make({ reply: answer })),
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 150 }),
  );
  yield* Console.log(`[mk] ${reply}`);
});

export const clientCommand = Command.make("client", {
  name: Flag.String("name").pipe(Flag.withDefault("Bot"), Flag.withDescription("Offline player name; also the client's directory in `clients` in the Minekube home.")),
  server: Flag.String("server").pipe(
    Flag.withDefault(slotDefault(({ server }) => `localhost:${server.port}`)),
    Flag.withMetavar("host:port"),
    shownDefault(`localhost:${defaults.server.port}, the dev server, moved by MINEKUBE_DEV_SLOT`),
    Flag.withDescription("The server to join on start."),
  ),
  showWindow: Flag.Boolean("show-window").pipe(Flag.withDefault(false), Flag.withDescription("Show the client's window. Hidden by default; the client plays the same.")),
  minecraft: Flag.String("minecraft").pipe(Flag.optional, Flag.withDescription("Run this Minecraft version as Mojang ships it instead: no Fabric, no client runtime, no bundles, its window shown.")),
  daemon: daemonFlag,
}, ({ name, server, showWindow, minecraft, daemon }) =>
  Effect.gen(function* () {
    const api = yield* HttpApiClient.make(Api, { baseUrl: daemon });
    yield* api.clients.create({ payload: { name, server, showWindow, ...(minecraft._tag === "Some" ? { minecraft: minecraft.value } : {}) } }).pipe(
      Effect.catchTag("HttpClientError", () => Effect.fail(ClientSetupFailed.make({ message: `No daemon at ${daemon}. Start it with \`mk daemon\`.` }))),
    );
    // The client runs as long as this command: stopping it stops the client.
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name } }).pipe(Effect.ignore));
    if (Option.isNone(minecraft)) yield* Effect.forkScoped(opOnDevServer(name, server).pipe(Effect.ignore));
    const events = yield* api.clients.events({ params: { name } });
    yield* Stream.runForEach(events, (event) => Effect.flatMap(describeEvent(event), Console.log));
  }).pipe(Effect.scoped)
).pipe(
  Command.withShortDescription("Run a Minecraft client in the daemon"),
  Command.withDescription(
    "Run a Minecraft client with Fabric and the Minekube client runtime in the daemon (mk daemon). " +
      "It joins the dev server as an offline player, an operator there, and its log and recordings stream here. Stopping the command stops the client.",
  ),
  Command.withExamples([
    { command: "mk client", description: "A hidden client named Bot on the dev server" },
    { command: "mk client --name Alice --show-window", description: "Another one you can watch" },
  ]),
);
