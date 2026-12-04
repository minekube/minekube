import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { parse as parseYaml } from "yaml";

const contractEntry = "META-INF/minekube/openapi.json";
const maxMetadataBytes = 1_048_576;

const readEntry = Effect.fn(function* (jar: string, entry: string) {
  const child = yield* ChildProcess.make("unzip", ["-p", jar, entry]);
  const { chunks, error, exitCode } = yield* Effect.all({
    chunks: child.stdout.pipe(
      Stream.runFoldEffect(
        () => ({ bytes: 0, chunks: [] as Uint8Array[] }),
        (state, chunk) => {
          state.bytes += chunk.byteLength;
          if (state.bytes > maxMetadataBytes) return Effect.fail(new Error(`${entry} is too large in ${jar}`));
          state.chunks.push(chunk);
          return Effect.succeed(state);
        },
      ),
      Effect.map((state) => state.chunks),
    ),
    error: child.stderr.pipe(Stream.decodeText, Stream.mkString),
    exitCode: child.exitCode,
  }, { concurrency: "unbounded" });
  if (exitCode === 11) return undefined;
  if (exitCode !== 0) return yield* Effect.fail(new Error(`Could not read ${jar}: ${error.trim()}`));
  return Buffer.concat(chunks).toString("utf8");
}, Effect.scoped);

const listJars = Effect.fn(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = path.resolve(target);
  const info = yield* fs.stat(absolute);
  if (info.type === "File" && absolute.toLowerCase().endsWith(".jar")) return [absolute];
  if (info.type !== "Directory") return yield* Effect.fail(new Error(`Expected a JAR or a directory: ${absolute}`));
  const entries = yield* fs.readDirectoryEntries(absolute);
  const plugins = entries.some(({ name, type }) => name === "plugins" && type === "Directory")
    ? yield* fs.readDirectoryEntries(path.join(absolute, "plugins"))
    : [];
  return [
    ...entries.filter(({ name, type }) => type !== "Directory" && name.toLowerCase().endsWith(".jar"))
      .map(({ name }) => path.join(absolute, name)),
    ...plugins.filter(({ name, type }) => type !== "Directory" && name.toLowerCase().endsWith(".jar"))
      .map(({ name }) => path.join(absolute, "plugins", name)),
  ].sort();
});

export const readJarContract = Effect.fn(function* (target: string) {
  const jars = yield* listJars(target);
  const contracts = yield* Effect.forEach(jars, (jar) => readEntry(jar, contractEntry).pipe(
    Effect.map((json) => ({ jar, json })),
  ), { concurrency: 4 });
  const found = contracts.filter((entry): entry is { jar: string; json: string } => entry.json !== undefined);
  if (found.length === 0) {
    return yield* Effect.fail(new Error(`No Minekube OpenAPI contract (${contractEntry}) found in ${target}. Run with --inspect to see plugin declarations.`));
  }
  const [first, ...others] = found;
  if (others.some(({ json }) => json !== first.json)) {
    return yield* Effect.fail(new Error(`Multiple different contracts found: ${found.map(({ jar }) => jar).join(", ")}. Select the target JAR directly.`));
  }
  return first.json;
});

const publicSignatures = Effect.fn(function* (jar: string, main: string) {
  const child = yield* ChildProcess.make("javap", ["-public", "-s", "-classpath", jar, main]);
  const { stdout, error, exitCode } = yield* Effect.all({
    stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
    error: child.stderr.pipe(Stream.decodeText, Stream.mkString),
    exitCode: child.exitCode,
  }, { concurrency: "unbounded" });
  if (exitCode !== 0) return { error: error.trim() };
  return { signatures: stdout.split("\n").map((line) => line.trim())
    .filter((line) => line.startsWith("public ") || line.startsWith("descriptor:")) };
}, Effect.scoped);

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const inspectJars = Effect.fn(function* (target: string) {
  const jars = yield* listJars(target);
  return yield* Effect.forEach(jars, Effect.fn(function* (jar) {
    const descriptors = yield* Effect.forEach([
      "plugin.yml", "paper-plugin.yml", "fabric.mod.json", "META-INF/mods.toml", "META-INF/neoforge.mods.toml",
    ], Effect.fn(function* (entry) {
      const source = yield* readEntry(jar, entry);
      if (source === undefined) return undefined;
      const descriptor = yield* Effect.try({
        try: () => object(entry.endsWith(".yml") ? parseYaml(source, { maxAliasCount: 0 })
          : entry.endsWith(".json") ? JSON.parse(source) : Bun.TOML.parse(source)),
        catch: (cause) => new Error(`Could not parse ${entry} in ${jar}`, { cause }),
      });
      if (!entry.endsWith(".yml")) return { entry, metadata: descriptor };
      const main = typeof descriptor.main === "string" ? descriptor.main : undefined;
      const api = main && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(main)
        ? yield* publicSignatures(jar, main)
        : undefined;
      return {
        entry, name: descriptor.name, version: descriptor.version, main,
        commands: descriptor.commands, permissions: descriptor.permissions, api,
      };
    }));
    return {
      jar,
      minekubeContract: (yield* readEntry(jar, contractEntry)) !== undefined,
      descriptors: descriptors.filter((descriptor) => descriptor !== undefined),
    };
  }), { concurrency: 4 });
});
