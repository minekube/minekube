import { Console, Data, Effect, FileSystem, Path, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { defaultServer } from "./dev.ts";
import { devtools } from "./devtools.ts";

class ServerSetupFailed extends Data.TaggedError("ServerSetupFailed")<{ readonly message: string }> {}

const Build = Schema.Struct({
  id: Schema.Number,
  downloads: Schema.Struct({
    "server:default": Schema.Struct({
      name: Schema.String,
      url: Schema.String,
      checksums: Schema.Struct({ sha256: Schema.String }),
    }),
  }),
});

const properties = (rconPassword: string) => [
  "server-port=25569",
  "online-mode=false",
  "gamemode=creative",
  "level-type=minecraft\\:flat",
  `generator-settings=${JSON.stringify({ layers: [{ block: "minecraft:bedrock", height: 1 }, { block: "minecraft:dirt", height: 2 }, { block: "minecraft:grass_block", height: 1 }], biome: "minecraft:plains" })}`,
  "generate-structures=false",
  "spawn-protection=0",
  "motd=Minekube Games dev server",
  // Local console access for tests and tools; the password is new for every server.
  "enable-rcon=true",
  "rcon.port=25575",
  `rcon.password=${rconPassword}`,
  "",
].join("\n");

/** The Paper build the runtime compiles against, pinned once in `apps/paper-runtime/gradle.properties`. */
const pinnedPaper = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.resolve(import.meta.dirname, "../../apps/paper-runtime/gradle.properties"));
  const value = (key: string) => text.split("\n").find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1).trim();
  const version = value("paperVersion");
  const build = value("paperBuild");
  if (version === undefined || build === undefined) {
    return yield* new ServerSetupFailed({ message: "apps/paper-runtime/gradle.properties has no paperVersion or paperBuild." });
  }
  return { version, build };
});

const downloadPaper = Effect.fn("downloadPaper")(function* (version: string, buildId: string, destination: string) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")),
    HttpClient.filterStatusOk,
  );
  const build = yield* client.get(`https://fill.papermc.io/v3/projects/paper/versions/${version}/builds/${buildId}`).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Build)),
  );
  const download = build.downloads["server:default"];
  yield* Console.log(`Downloading Paper ${version} build ${build.id}`);
  const bytes = new Uint8Array(yield* client.get(download.url).pipe(Effect.flatMap((response) => response.arrayBuffer)));
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  if (sha256 !== download.checksums.sha256) {
    return yield* new ServerSetupFailed({ message: `Checksum mismatch for ${download.name}` });
  }
  yield* fs.writeFile(destination, bytes);
});

export const serverCommand = Command.make("server", {
  server: Flag.String("server").pipe(Flag.optional, Flag.withDescription("Server directory. Defaults to the monorepo's .dev/server.")),
  java: Flag.String("java").pipe(Flag.withDefault("java"), Flag.withDescription("Java executable. GraalVM JDKs JIT-compile game code.")),
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription("Accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for a new server.")),
}, ({ server, java, eula }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = server._tag === "Some" ? path.resolve(server.value) : yield* defaultServer;
    yield* fs.makeDirectory(path.join(directory, "plugins"), { recursive: true });

    const eulaFile = path.join(directory, "eula.txt");
    if (!(yield* fs.exists(eulaFile))) {
      if (!eula) return yield* new ServerSetupFailed({ message: "Pass --accept-eula to accept the Minecraft EULA for this server." });
      yield* fs.writeFileString(eulaFile, "eula=true\n");
    }
    const propertiesFile = path.join(directory, "server.properties");
    if (!(yield* fs.exists(propertiesFile))) yield* fs.writeFileString(propertiesFile, properties(crypto.randomUUID()));
    // A new pin downloads its jar; the world upgrades on the next start.
    const paper = yield* pinnedPaper;
    const jarName = `paper-${paper.version}-${paper.build}.jar`;
    if (!(yield* fs.exists(path.join(directory, jarName)))) yield* downloadPaper(paper.version, paper.build, path.join(directory, jarName));

    const runtime = path.resolve(import.meta.dirname, "../../apps/paper-runtime");
    yield* Console.log("Building the Minekube Paper runtime");
    const built = yield* spawner.exitCode(ChildProcess.make(path.join(runtime, "gradlew"), ["-q", "jar"], {
      cwd: runtime, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    }));
    if (built !== 0) return yield* new ServerSetupFailed({ message: "The runtime build failed." });
    yield* fs.copyFile(path.join(runtime, "build/libs/minekube-paper-runtime.jar"), path.join(directory, "plugins/minekube-paper-runtime.jar"));

    yield* Effect.forkScoped(devtools(directory));
    yield* Console.log(`Starting Paper ${paper.version} build ${paper.build} in ${directory} on port 25569`);
    yield* spawner.exitCode(ChildProcess.make(java, ["-Xms512M", "-Xmx2G", "-jar", jarName, "--nogui"], {
      cwd: directory, stdin: "inherit", stdout: "inherit", stderr: "inherit",
    }));
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Set up and run the single local Paper dev server with the Minekube runtime and the Effect UI devtools."));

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
