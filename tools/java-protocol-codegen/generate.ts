import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { downloadServer, fetchManifest } from "./download-server";
import { directions, phases, ProtocolLayout, ProtocolLayoutJson, ProtocolLayoutsJson } from "./protocol-layout";
import type { PayloadField } from "./protocol-layout";
import { renderRust, renderRustVersions } from "./render-rust";
import { CodegenFailed } from "./failure";

const Version = Schema.Struct({ id: Schema.String, protocol_version: Schema.Int });
const Packets = Schema.Record(Schema.String, Schema.Struct({ protocol_id: Schema.Int }));
const Report = Schema.Record(
  Schema.Literals(phases),
  Schema.Struct({
    clientbound: Schema.optionalKey(Packets),
    serverbound: Schema.optionalKey(Packets),
  }),
);

const namespace = "net.minecraft.network.protocol";
const targets = [
  { javaClass: `${namespace}.common.ClientboundKeepAlivePacket`, name: "minecraft:keep_alive" },
  { javaClass: `${namespace}.common.ClientboundPingPacket`, name: "minecraft:ping" },
  { javaClass: `${namespace}.game.ClientboundSetHealthPacket`, name: "minecraft:set_health" },
  { javaClass: `${namespace}.login.ClientboundLoginCompressionPacket`, name: "minecraft:login_compression" },
] as const;

const primitives = {
  Long: { descriptor: "J", wireType: "i64" },
  Int: { descriptor: "I", wireType: "i32" },
  Float: { descriptor: "F", wireType: "f32" },
  VarInt: { descriptor: "I", wireType: "varint" },
} as const;
const isPrimitive = (name: string): name is keyof typeof primitives => Object.hasOwn(primitives, name);

const runCommand = Effect.fn(function* (executable: string, args: string[], cwd?: string) {
  const child = yield* ChildProcess.make(executable, args, { cwd });
  const { stdout, stderr, exitCode } = yield* Effect.all({
    stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
    stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
    exitCode: child.exitCode,
  }, { concurrency: "unbounded" });
  if (exitCode !== 0) {
    const output = [stdout, stderr].join("\n").trim();
    return yield* new CodegenFailed({ message: `${executable} exited with code ${exitCode}\n${output}` });
  }
  return stdout;
}, Effect.scoped);

const instructions = Effect.fn(function* (disassembly: string, method: string) {
  const lines = disassembly.split("\n");
  const start = lines.indexOf(`  ${method}`);
  const body = lines.slice(start + 1);
  const code = body.indexOf("    Code:");
  if (start < 0 || code !== 2) {
    return yield* new CodegenFailed({ message: `Missing bytecode for ${method}` });
  }
  const result = [];
  for (const line of body.slice(code + 2)) {
    const operation = line.match(/^\s+\d+: (\w+)(?:\s+.*?)?(?:\s+\/\/ (.*))?$/);
    if (!operation) break;
    result.push([operation[1], operation[2]].filter(Boolean).join(" "));
  }
  return result;
});

const extractFields = Effect.fn(function* (disassembly: string, className: string) {
  const buffer = "net.minecraft.network.FriendlyByteBuf";
  const descriptor = "Lnet/minecraft/network/FriendlyByteBuf;";
  const classPath = className.replaceAll(".", "/");
  const [, bootstrap] = disassembly.split("\nBootstrapMethods:\n");
  const [, encoder, decoder] = bootstrap?.split(/(?:^|\n)  \d+: #/) ?? [];
  const writeHandle = `REF_invokeVirtual ${classPath}.write:(${descriptor})V`;
  const readHandle = `REF_newInvokeSpecial ${classPath}."<init>":(${descriptor})V`;
  const initialize = yield* instructions(disassembly, "static {};");
  if (!encoder?.includes(writeHandle) || !decoder?.includes(readHandle) ||
      initialize.join("\n") !== [
        "invokedynamic InvokeDynamic #0:encode:()Lnet/minecraft/network/codec/StreamMemberEncoder;",
        "invokedynamic InvokeDynamic #1:decode:()Lnet/minecraft/network/codec/StreamDecoder;",
        `invokestatic InterfaceMethod net/minecraft/network/protocol/Packet.codec:(Lnet/minecraft/network/codec/StreamMemberEncoder;Lnet/minecraft/network/codec/StreamDecoder;)Lnet/minecraft/network/codec/StreamCodec;`,
        "putstatic Field STREAM_CODEC:Lnet/minecraft/network/codec/StreamCodec;",
        "return",
      ].join("\n")) {
    return yield* new CodegenFailed({ message: `Unsupported STREAM_CODEC initializer in ${className}` });
  }

  const writer = yield* instructions(disassembly, `private void write(${buffer});`);
  const reader = yield* instructions(disassembly, `private ${className}(${buffer});`);
  const fields: (typeof PayloadField.Type)[] = [];
  const expectedReader = ["aload_0", 'invokespecial Method java/lang/Object."<init>":()V'];
  for (let offset = 0; offset < writer.length - 1; offset += 5) {
    const [loadBuffer, loadSelf, fieldRead, method, pop] = writer.slice(offset, offset + 5);
    const field = fieldRead?.match(/^getfield Field ([a-z][A-Za-z0-9]*):([JIF])$/);
    const codec = method?.match(/^invokevirtual Method net\/minecraft\/network\/FriendlyByteBuf\.write(Long|Int|Float|VarInt):\(([JIF])\)Lnet\/minecraft\/network\/FriendlyByteBuf;$/);
    const primitive = codec?.[1];
    if (loadBuffer !== "aload_1" || loadSelf !== "aload_0" || pop !== "pop" || !field || !codec || primitive === undefined || !isPrimitive(primitive)) {
      return yield* new CodegenFailed({ message: `Unsupported writer in ${className} at instruction ${offset}` });
    }
    const [, javaName, type] = field;
    if (type !== primitives[primitive].descriptor || type !== codec[2]) {
      return yield* new CodegenFailed({ message: `Invalid field mapping for ${className}.${javaName}` });
    }
    fields.push({ name: javaName, wireType: primitives[primitive].wireType });
    expectedReader.push("aload_0", "aload_1",
      `invokevirtual Method net/minecraft/network/FriendlyByteBuf.read${primitive}:()${type}`,
      `putfield Field ${javaName}:${type}`);
  }

  expectedReader.push("return");
  if (fields.length === 0 || writer.at(-1) !== "return" || reader.join("\n") !== expectedReader.join("\n")) {
    return yield* new CodegenFailed({ message: `Reader and writer do not match in ${className}` });
  }
  return fields;
});

const extractLayout = Effect.fn(function* (jar: string, packetsFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const versionJson = yield* runCommand("unzip", ["-p", jar, "version.json"]);
  const version = yield* Schema.decodeEffect(Schema.fromJsonString(Version))(versionJson);
  const reportJson = yield* fs.readFileString(packetsFile);
  const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(reportJson);
  const packets = phases.flatMap((phase) => directions.flatMap((direction) =>
    Object.entries(report[phase][direction] ?? {})
      .sort(([, left], [, right]) => left.protocol_id - right.protocol_id)
      .map(([name, packet]) => ({ phase, direction, name, id: packet.protocol_id })),
  ));
  const payloads = yield* Effect.forEach(targets, ({ name, javaClass }) => Effect.gen(function* () {
    const disassembly = yield* runCommand("javap", ["-classpath", jar, "-p", "-c", "-v", javaClass]);
    const fields = yield* extractFields(disassembly, javaClass);
    return { name, direction: "clientbound" as const, javaClass, fields };
  }));
  return yield* Schema.decodeEffect(ProtocolLayout)({
    minecraftVersion: version.id,
    protocolVersion: version.protocol_version,
    packets,
    payloads,
  });
});

const extractBundleLayout = Effect.fn(function* (bundle: string, scratch: string) {
  const path = yield* Path.Path;
  const versions = yield* runCommand("unzip", ["-p", bundle, "META-INF/versions.list"]);
  const serverPath = versions.trim().match(/^[a-f0-9]{64}\t[\w.-]+\t([\w.-]+\/server-[\w.-]+\.jar)$/)?.[1];
  if (!serverPath) {
    return yield* new CodegenFailed({ message: "Expected one server JAR in the Mojang bundle's versions.list" });
  }
  yield* runCommand("java", [
    "-DbundlerMainClass=net.minecraft.data.Main", "-jar", bundle, "--reports", "--output", "output",
  ], scratch);
  return yield* extractLayout(
    path.join(scratch, "versions", serverPath),
    path.join(scratch, "output", "reports", "packets.json"),
  );
});

const extractVersion = Effect.fn(function* (manifest: Effect.Success<ReturnType<typeof fetchManifest>>, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-java-codegen-" });
  const bundle = path.join(scratch, "server.jar");
  yield* downloadServer(manifest, version, bundle);
  const layout = yield* extractBundleLayout(bundle, scratch);
  if (layout.minecraftVersion !== version) {
    return yield* new CodegenFailed({ message: `Requested Minecraft ${version}, but the server JAR contains ${layout.minecraftVersion}` });
  }
  return layout;
}, Effect.scoped);

type OutputOptions = { output: string; schemaOutput: Option.Option<string> };

const resolveOutputs = Effect.fn(function* ({ output, schemaOutput }: OutputOptions, localBundle?: string) {
  const path = yield* Path.Path;
  const rustFile = path.resolve(output);
  const layoutFile = Option.map(schemaOutput, (file) => path.resolve(file));
  if (rustFile === localBundle || Option.contains(layoutFile, rustFile) ||
      (localBundle !== undefined && Option.contains(layoutFile, localBundle))) {
    return yield* new CodegenFailed({ message: "The server JAR, Rust output, and JSON layout must use distinct paths" });
  }
  return { rustFile, layoutFile };
});

const generate = Effect.fn(function* ({ input, ...options }: OutputOptions & { input: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isVersion = /^\d[\w.-]*$/.test(input) &&
    !input.toLowerCase().endsWith(".jar") &&
    !(yield* fs.exists(input));
  const bundle = isVersion ? undefined : path.resolve(input);
  const { rustFile, layoutFile } = yield* resolveOutputs(options, bundle);
  let layout: typeof ProtocolLayout.Type;
  if (bundle === undefined) {
    const manifest = yield* fetchManifest();
    layout = yield* extractVersion(manifest, input);
  } else {
    const info = yield* fs.stat(bundle);
    if (info.type !== "File") {
      return yield* new CodegenFailed({ message: `Expected a server JAR file: ${bundle}` });
    }
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-java-codegen-" });
    layout = yield* extractBundleLayout(bundle, scratch);
  }
  if (Option.isSome(layoutFile)) {
    const json = yield* Schema.encodeEffect(ProtocolLayoutJson)(layout);
    yield* fs.writeFileString(layoutFile.value, `${json}\n`);
  }
  yield* fs.writeFileString(rustFile, renderRust(layout));
  yield* Effect.log(`${layout.minecraftVersion} / ${layout.protocolVersion}: ${layout.packets.length} packet IDs, ${layout.payloads.length} payload codecs`);
}, Effect.scoped);

const schemaOutput = Flag.File("schema-output").pipe(
  Flag.withDescription("Also write the validated packet layout as JSON."),
  Flag.optional,
);

const versions = Command.make("versions", {
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Include snapshots and historical versions."),
    Flag.withDefault(false),
  ),
}, ({ all }) => Effect.gen(function* () {
  const manifest = yield* fetchManifest();
  const ids = manifest.versions.filter((entry) => all || entry.type === "release").map((entry) => entry.id);
  yield* Console.log(ids.join("\n"));
})).pipe(
  Command.withDescription("List Minecraft Java versions from Mojang's catalog, newest first."),
);

const multi = Command.make("multi", {
  versions: Argument.String("minecraft-version").pipe(Argument.atLeast(2)),
  output: Flag.File("output").pipe(Flag.withDescription("Path to the generated Rust module.")),
  schemaOutput,
}, ({ versions, ...options }) => Effect.gen(function* () {
  if (new Set(versions).size !== versions.length) {
    return yield* new CodegenFailed({ message: "Specify each Minecraft version only once." });
  }
  const fs = yield* FileSystem.FileSystem;
  const { rustFile, layoutFile } = yield* resolveOutputs(options);
  const manifest = yield* fetchManifest();
  const layouts = yield* Effect.forEach(versions, (version) => extractVersion(manifest, version));
  const source = yield* renderRustVersions(layouts);
  if (Option.isSome(layoutFile)) {
    const json = yield* Schema.encodeEffect(ProtocolLayoutsJson)(layouts);
    yield* fs.writeFileString(layoutFile.value, `${json}\n`);
  }
  yield* fs.writeFileString(rustFile, source);
  yield* Effect.log(`Generated Java packet modules for ${layouts.map((layout) =>
    `${layout.minecraftVersion} (${layout.protocolVersion})`).join(", ")}`);
})).pipe(
  Command.withDescription("Generate one Rust module with packet tables for two or more Minecraft Java versions."),
);

const cli = Command.make("java-protocol-codegen", {
  input: Argument.String("version-or-jar").pipe(
    Argument.withDescription("Minecraft Java version to download, or the path to a local server JAR."),
  ),
  output: Argument.File("output.rs"),
  schemaOutput,
}, generate).pipe(
  Command.withDescription("Generate Rust packet code from a Mojang Minecraft Java server JAR."),
  Command.withSubcommands([versions, multi]),
);

Command.run(cli, { version: "0.1.0" }).pipe(
  Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  BunRuntime.runMain,
);
