/**
 * Minestom as Maven Central has it: one library, `net.minestom:minestom:<version>`, and the libraries it loads, which a
 * Minestom server is started with (`mk server`) and a project's types are generated from (`mk types`). Minestom has no
 * server jar with everything in it, as Paper and Velocity do, so `mk` resolves what it loads as Gradle does for a
 * program that depends on it: the runtime dependencies from each module's Gradle module metadata, else its POM, the
 * highest version of a module wherever two are asked for, and the exclusions on the way. Resolved once per version
 * into the Minekube home (`cache/minestom/<version>.json`), so a later start needs nothing but the jars.
 */
import { Array, Console, Effect, FileSystem, Option, Order, Path, Schema, String } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { type Artifact, folderOf, mavenCentral, mavenJar } from "./maven.ts";

export class MinestomUnavailable extends Schema.TaggedError<MinestomUnavailable, { readonly brand: unique symbol }>()("MinestomUnavailable", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** Minestom's own module. */
export const minestomModule = { group: "net.minestom", artifact: "minestom" } as const;

/** A module a dependency excludes from what it brings: a whole group without `artifact`. */
interface Exclusion {
  readonly group: string;
  readonly artifact?: string;
}

/** A dependency as a module declares it: the module and version it asks for, and what it excludes. */
interface Dependency {
  readonly group: string;
  readonly artifact: string;
  readonly version: string;
  readonly excludes: ReadonlyArray<Exclusion>;
}

/**
 * What running a module takes: its jar (none for a module of only metadata; that of another module where its metadata
 * points there), its dependencies and the versions it constrains others to.
 */
interface Metadata {
  readonly jar: Option.Option<Jar>;
  readonly dependencies: ReadonlyArray<Dependency>;
  readonly constraints: ReadonlyArray<Dependency>;
}

/** A module's jar: where it is, and its file. */
type Jar = Artifact & { readonly file: string };

const keyOf = ({ group, artifact }: { readonly group: string; readonly artifact: string }) => `${group}:${artifact}`;

// Versions, ordered as Gradle orders them: split into numbers and words, numbers by value and above words, the words
// of pre-releases below everything else and those of releases above, and a version with one more part above it if
// that part is a number (1.0.1 > 1.0), below if it is a word (1.0-rc1 < 1.0).
const special = ["dev", "rc", "snapshot", "final", "ga", "release", "sp"];

const partsOfVersion = (version: string): ReadonlyArray<string> => Option.getOrElse(String.match(String.toLowerCase(version), /[0-9]+|[a-z]+/g), () => []);

const isNumber = (part: string) => /^[0-9]+$/.test(part);

const comparePart = (a: string, b: string): -1 | 0 | 1 => {
  if (isNumber(a) && isNumber(b)) return Order.Number(Number(a), Number(b));
  if (isNumber(a) !== isNumber(b)) return isNumber(a) ? 1 : -1;
  const [x, y] = [special.indexOf(a), special.indexOf(b)];
  // `dev` is below any word, the rest of the special words above any other.
  if (x === -1 && y === -1) return Order.String(a, b);
  if (x === -1) return y === 0 ? 1 : -1;
  if (y === -1) return x === 0 ? -1 : 1;
  return Order.Number(x, y);
};

/** Gradle's order of versions. */
const versionOrder: Order.Order<string> = Order.make((a, b) => {
  const [x, y] = [partsOfVersion(a), partsOfVersion(b)];
  for (let index = 0; index < Math.max(x.length, y.length); index++) {
    const [p, q] = [x[index], y[index]];
    if (p === undefined) return q !== undefined && isNumber(q) ? -1 : 1;
    if (q === undefined) return isNumber(p) ? 1 : -1;
    const compared = comparePart(p, q);
    if (compared !== 0) return compared;
  }
  return 0;
});

/** `versions` from the lowest to the highest, as Gradle orders them. */
export const sortVersions = (versions: Iterable<string>) => Array.sort(versions, versionOrder);

// Gradle module metadata (https://github.com/gradle/gradle/blob/master/platforms/documentation/docs/src/docs/design/gradle-module-metadata-latest-specification.md),
// as far as running a library takes it.
const ModuleVersion = Schema.Struct({
  requires: Schema.optionalKey(Schema.String),
  strictly: Schema.optionalKey(Schema.String),
  prefers: Schema.optionalKey(Schema.String),
});
const ModuleDependency = Schema.Struct({
  group: Schema.String,
  module: Schema.String,
  version: Schema.optionalKey(ModuleVersion),
  excludes: Schema.optionalKey(Schema.Array(Schema.Struct({ group: Schema.String, module: Schema.String }))),
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const Variant = Schema.Struct({
  name: Schema.String,
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  dependencies: Schema.optionalKey(Schema.Array(ModuleDependency)),
  dependencyConstraints: Schema.optionalKey(Schema.Array(ModuleDependency)),
  files: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String }))),
  "available-at": Schema.optionalKey(Schema.Struct({ url: Schema.String, group: Schema.String, module: Schema.String, version: Schema.String })),
});
const ModuleFile = Schema.fromJsonString(Schema.Struct({ variants: Schema.Array(Variant) }));
type Variant = typeof Variant.Type;

/** The variant a program runs with: a library for the Java runtime, its dependencies outside its jar where it has a choice. */
const runtimeVariant = (variants: ReadonlyArray<Variant>) => {
  const running = Array.filter(variants, ({ attributes }) => attributes?.["org.gradle.usage"] === "java-runtime" && attributes["org.gradle.category"] === "library");
  return Option.orElse(Array.findFirst(running, ({ attributes }) => attributes?.["org.gradle.dependency.bundling"] === "external"), () => Array.head(running));
};

/** A module's dependency, or none for a platform (a BOM), whose versions Gradle takes as constraints only. */
const fromModule = (dependency: typeof ModuleDependency.Type): Option.Option<Dependency> => {
  const category = dependency.attributes?.["org.gradle.category"];
  const version = dependency.version?.strictly ?? dependency.version?.requires ?? dependency.version?.prefers;
  if (category === "platform" || category === "enforced-platform" || version === undefined) return Option.none();
  return Option.some({
    group: dependency.group,
    artifact: dependency.module,
    version,
    excludes: Array.map(dependency.excludes ?? [], ({ group, module }) => (module === "*" ? { group } : { group, artifact: module })),
  });
};

// POMs, as far as running a library takes them: the dependencies of the project itself, without those for tests,
// provided by the platform or optional, their versions from properties or the dependency management of a parent.
const strip = (xml: string, element: string) => String.replaceAll(xml, new RegExp(`<${element}>[\\s\\S]*?</${element}>`, "g"), "");

const elementOf = (xml: string, element: string) => Option.fromNullishOr(new RegExp(`<${element}>([\\s\\S]*?)</${element}>`).exec(xml)?.[1]).pipe(Option.map(String.trim));

const elementsOf = (xml: string, element: string) => Array.map(Array.fromIterable(String.matchAll(xml, new RegExp(`<${element}>([\\s\\S]*?)</${element}>`, "g"))), (match) => match[1] ?? "");

interface Pom {
  readonly coordinate: Artifact;
  readonly properties: ReadonlyMap<string, string>;
  /** Versions by `group:artifact` from `<dependencyManagement>`. */
  readonly managed: ReadonlyMap<string, string>;
  /** The dependencies' XML, without their test, provided and optional ones. */
  readonly dependencies: ReadonlyArray<string>;
}

/** Everything `<dependency>` XML says, `${…}` resolved with `properties`. */
const readDependency = (xml: string, properties: ReadonlyMap<string, string>) => {
  const value = (element: string) => Option.map(elementOf(xml, element), (text) => Array.reduce(Array.fromIterable(properties), text, (result, [name, replacement]) => String.replaceAll(result, `\${${name}}`, replacement)));
  return {
    group: Option.getOrElse(value("groupId"), () => ""),
    artifact: Option.getOrElse(value("artifactId"), () => ""),
    version: value("version"),
    scope: Option.getOrElse(value("scope"), () => "compile"),
    optional: Option.getOrElse(value("optional"), () => "false") === "true",
    type: Option.getOrElse(value("type"), () => "jar"),
    classifier: value("classifier"),
    excludes: Array.map(elementsOf(xml, "exclusion"), (exclusion): Exclusion => {
      const group = Option.getOrElse(elementOf(exclusion, "groupId"), () => "*");
      const artifact = Option.getOrElse(elementOf(exclusion, "artifactId"), () => "*");
      return artifact === "*" ? { group } : { group, artifact };
    }),
  };
};

/** Where to look for a module's metadata, and with what. */
interface Repository {
  readonly url: string;
  readonly http: HttpClient.HttpClient;
}

/** The text at `url`, none if the repository has no such file. */
const fetchText = Effect.fn("fetchText")(function* (repository: Repository, url: string) {
  const failed = (reason: string) => MinestomUnavailable.make({ reason: `Reading ${url}: ${reason}` });
  const response = yield* Effect.mapError(repository.http.get(url), (error) => failed(error.message));
  if (response.status === 404) return Option.none<string>();
  if (response.status !== 200) return yield* failed(`HTTP ${response.status}`);
  const text = yield* Effect.mapError(response.text, (error) => failed(error.message));
  return Option.some(text);
});

/** A POM with what its parents add: their properties and dependency management, its own taking precedence. */
const readPom = (repository: Repository, artifact: Artifact): Effect.Effect<Pom, MinestomUnavailable> =>
  Effect.gen(function* () {
    const url = `${folderOf(repository.url, artifact)}/${artifact.artifact}-${artifact.version}.pom`;
    const text = yield* fetchText(repository, url);
    if (Option.isNone(text)) return yield* MinestomUnavailable.make({ reason: `${keyOf(artifact)}:${artifact.version} is not at ${url}` });
    const xml = String.replaceAll(text.value, /<!--[\s\S]*?-->/g, "");
    const parentXml = elementOf(xml, "parent");
    const parent = yield* Option.match(parentXml, {
      onNone: () => Effect.succeed(Option.none<Pom>()),
      onSome: (element) => {
        const coordinate = { group: Option.getOrElse(elementOf(element, "groupId"), () => ""), artifact: Option.getOrElse(elementOf(element, "artifactId"), () => ""), version: Option.getOrElse(elementOf(element, "version"), () => "") };
        return Effect.asSome(readPom(repository, coordinate));
      },
    });
    const own = strip(strip(strip(strip(xml, "parent"), "build"), "profiles"), "reporting");
    const properties = new Map(Option.match(parent, { onNone: () => [], onSome: (pom) => [...pom.properties] }));
    for (const [, name, value] of Option.match(elementOf(own, "properties"), { onNone: () => [], onSome: (block) => String.matchAll(block, /<([A-Za-z0-9_.-]+)>([^<]*)<\/\1>/g) })) {
      if (name !== undefined && value !== undefined) properties.set(name, String.trim(value));
    }
    for (const [name, value] of [["project.groupId", artifact.group], ["project.artifactId", artifact.artifact], ["project.version", artifact.version], ["version", artifact.version]] as const) {
      properties.set(name, value);
    }
    Option.map(parent, ({ coordinate }) => properties.set("project.parent.version", coordinate.version));
    const managed = new Map(Option.match(parent, { onNone: () => [], onSome: (pom) => [...pom.managed] }));
    for (const xml of Option.match(elementOf(own, "dependencyManagement"), { onNone: () => [], onSome: (block) => elementsOf(block, "dependency") })) {
      const dependency = readDependency(xml, properties);
      if (Option.isSome(dependency.version) && dependency.scope !== "import") managed.set(keyOf(dependency), dependency.version.value);
    }
    const dependencies = Option.match(elementOf(strip(own, "dependencyManagement"), "dependencies"), { onNone: () => [], onSome: (block) => elementsOf(block, "dependency") });
    return { coordinate: artifact, properties, managed, dependencies };
  });

/** A POM's runtime dependencies. */
const fromPom = Effect.fn("fromPom")(function* (pom: Pom) {
  const dependencies: Dependency[] = [];
  for (const xml of pom.dependencies) {
    const dependency = readDependency(xml, pom.properties);
    if (dependency.optional || !["compile", "runtime"].includes(dependency.scope) || dependency.type !== "jar" || Option.isSome(dependency.classifier)) continue;
    const version = Option.getOrElse(dependency.version, () => pom.managed.get(keyOf(dependency)) ?? "");
    if (version === "" || String.includes(version, "${") || /^[[(]/.test(version)) {
      return yield* MinestomUnavailable.make({ reason: `${keyOf(pom.coordinate)}:${pom.coordinate.version} asks for ${keyOf(dependency)} in a version mk cannot tell (${version === "" ? "none" : version})` });
    }
    dependencies.push({ group: dependency.group, artifact: dependency.artifact, version, excludes: dependency.excludes });
  }
  return dependencies;
});

/** What running `artifact` takes, from its Gradle module metadata where it publishes some, else its POM. */
const metadataOf = (repository: Repository, artifact: Artifact): Effect.Effect<Metadata, MinestomUnavailable> =>
  Effect.gen(function* () {
    const folder = folderOf(repository.url, artifact);
    const name = `${artifact.artifact}-${artifact.version}`;
    const module = yield* fetchText(repository, `${folder}/${name}.module`);
    if (Option.isNone(module)) {
      const pom = yield* readPom(repository, artifact);
      return { jar: Option.some({ ...artifact, file: `${name}.jar` }), dependencies: yield* fromPom(pom), constraints: [] };
    }
    const { variants } = yield* Schema.decodeEffect(ModuleFile)(module.value).pipe(
      Effect.mapError((error) => MinestomUnavailable.make({ reason: `${folder}/${name}.module: ${error.message}` })),
    );
    const variant = runtimeVariant(variants);
    if (Option.isNone(variant)) return yield* MinestomUnavailable.make({ reason: `${keyOf(artifact)}:${artifact.version} has no variant for the Java runtime` });
    const elsewhere = variant.value["available-at"];
    if (elsewhere !== undefined) return yield* metadataOf(repository, { group: elsewhere.group, artifact: elsewhere.module, version: elsewhere.version });
    return {
      jar: Option.map(Array.head(variant.value.files ?? []), ({ url }) => ({ ...artifact, file: url })),
      dependencies: Array.getSomes(Array.map(variant.value.dependencies ?? [], fromModule)),
      constraints: Array.getSomes(Array.map(variant.value.dependencyConstraints ?? [], fromModule)),
    };
  });

const excluded = (excludes: ReadonlyArray<Exclusion>, { group, artifact }: { readonly group: string; readonly artifact: string }) =>
  Array.some(excludes, (exclusion) => (exclusion.group === "*" || exclusion.group === group) && (exclusion.artifact === undefined || exclusion.artifact === artifact));

/**
 * Everything running `root` takes from `repository`, root first, each module once in the version Gradle would pick:
 * the highest any module in the graph asks for, its dependencies those of that version. Resolved again with the
 * versions picked until they stay the same.
 */
export const resolveClosure = Effect.fn("resolveClosure")(function* (root: Artifact, repository: string) {
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")));
  const source = { url: repository, http };
  const known = new Map<string, Metadata>();
  const metadata = (artifact: Artifact) => {
    const key = `${keyOf(artifact)}:${artifact.version}`;
    const cached = known.get(key);
    return cached === undefined ? Effect.tap(metadataOf(source, artifact), (found) => Effect.sync(() => known.set(key, found))) : Effect.succeed(cached);
  };
  let picked = new Map<string, string>([[keyOf(root), root.version]]);
  for (let round = 0; round < 20; round++) {
    const asked = new Map<string, string>([[keyOf(root), root.version]]);
    const ask = (dependency: Dependency) => {
      const current = asked.get(keyOf(dependency));
      if (current === undefined || versionOrder(dependency.version, current) > 0) asked.set(keyOf(dependency), dependency.version);
    };
    const order: Jar[] = [];
    const constraints: Dependency[] = [];
    const queue: Array<{ readonly group: string; readonly artifact: string; readonly excludes: ReadonlyArray<Exclusion> }> = [{ ...root, excludes: [] }];
    const seen = new Set([keyOf(root)]);
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const key = keyOf(next);
      const version = picked.get(key) ?? asked.get(key) ?? "";
      const found = yield* metadata({ group: next.group, artifact: next.artifact, version });
      if (Option.isSome(found.jar)) order.push(found.jar.value);
      constraints.push(...found.constraints);
      for (const dependency of found.dependencies) {
        if (excluded(next.excludes, dependency)) continue;
        ask(dependency);
        if (seen.has(keyOf(dependency))) continue;
        seen.add(keyOf(dependency));
        queue.push({ group: dependency.group, artifact: dependency.artifact, excludes: [...next.excludes, ...dependency.excludes] });
      }
    }
    // A constraint counts for a module in the graph only.
    for (const constraint of constraints) if (seen.has(keyOf(constraint))) ask(constraint);
    const same = asked.size === picked.size && Array.every([...asked], ([key, version]) => picked.get(key) === version);
    if (same) return order;
    picked = asked;
  }
  return yield* MinestomUnavailable.make({ reason: `The versions of ${keyOf(root)}:${root.version}'s dependencies do not settle` });
});

const Closure = Schema.fromJsonString(Schema.Array(Schema.Struct({ group: Schema.String, artifact: Schema.String, version: Schema.String, file: Schema.String })), { space: 2 });

/**
 * The jars of Minestom `version` and everything it loads, Minestom's first, downloaded into `<cache>/maven` unless they
 * are there: resolved from Maven Central once, then from `<cache>/minestom/<version>.json`.
 */
export const minestomJars = Effect.fn("minestomJars")(function* (version: string, cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(cache, "minestom", `${version}.json`);
  const saved = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(Closure)), Effect.option);
  const closure = yield* Option.match(saved, {
    onSome: Effect.succeed,
    onNone: () =>
      Effect.gen(function* () {
        yield* Console.log(`Resolving Minestom ${version} and what it loads from Maven Central`);
        const resolved = yield* resolveClosure({ ...minestomModule, version }, mavenCentral).pipe(
          Effect.mapError((error) => MinestomUnavailable.make({ reason: `Minestom ${version}: ${error.message}. Name a release from https://central.sonatype.com/artifact/net.minestom/minestom/versions.` })),
        );
        const json = yield* Schema.encodeEffect(Closure)(resolved);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `${json}\n`);
        return resolved;
      }),
  });
  return yield* Effect.forEach(closure, (artifact) => mavenJar(artifact, mavenCentral, path.join(cache, "maven")), { concurrency: 4 });
});
