/** What Minestom loads, resolved as Gradle does, against a fake Maven repository. */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, Layer, Schema, String } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { resolveClosure, sortVersions } from "./minestom.ts";

const module = (dependencies: ReadonlyArray<object>, extra: object = {}) => ({
  formatVersion: "1.1",
  variants: [
    { name: "apiElements", attributes: { "org.gradle.category": "library", "org.gradle.usage": "java-api" }, dependencies: [] },
    { name: "runtimeElements", attributes: { "org.gradle.category": "library", "org.gradle.usage": "java-runtime", "org.gradle.dependency.bundling": "external" }, dependencies, ...extra },
  ],
  });

const dependency = (group: string, module: string, version: string, extra: object = {}) => ({ group, module, version: { requires: version }, ...extra });

const pom = (body: string) => `<project><modelVersion>4.0.0</modelVersion>${body}</project>`;

/** The files of the repository at https://repo.invalid/maven: POMs as text, module metadata as JSON. */
const files: Readonly<Record<string, string | object>> = {
  "org/game/server/1.0/server-1.0.module": module([
    dependency("org.lib", "logging", "1.0"),
    dependency("org.lib", "json", "2.0", { excludes: [{ group: "org.unwanted", module: "*" }] }),
    // A platform: its versions are constraints, its jar is none.
    dependency("org.lib", "bom", "1.0", { attributes: { "org.gradle.category": "platform" } }),
  ], { files: [{ name: "server-1.0.jar", url: "server-1.0.jar" }] }),
  // Module metadata of a variant that lives in another module.
  "org/lib/logging/1.0/logging-1.0.module": {
    variants: [{ name: "jvmRuntimeElements-published", attributes: { "org.gradle.category": "library", "org.gradle.usage": "java-runtime" }, "available-at": { url: "../../logging-jvm/1.0/logging-jvm-1.0.module", group: "org.lib", module: "logging-jvm", version: "1.0" } }],
  },
  "org/lib/logging-jvm/1.0/logging-jvm-1.0.module": module([dependency("org.lib", "util", "1.0")], { files: [{ name: "logging-jvm-1.0.jar", url: "logging-jvm-1.0.jar" }] }),
  // A POM whose dependency's version is its parent's property; its test, provided and optional ones are not loaded.
  "org/lib/json/2.0/json-2.0.pom": pom(`
    <parent><groupId>org.lib</groupId><artifactId>json-parent</artifactId><version>2.0</version></parent>
    <!-- <dependencies><dependency><groupId>org.commented</groupId><artifactId>out</artifactId><version>1</version></dependency></dependencies> -->
    <dependencies>
      <dependency><groupId>org.lib</groupId><artifactId>util</artifactId><version>\${util.version}</version></dependency>
      <dependency><groupId>org.lib</groupId><artifactId>annotations</artifactId></dependency>
      <dependency><groupId>org.unwanted</groupId><artifactId>anything</artifactId><version>1</version></dependency>
      <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13</version><scope>test</scope></dependency>
      <dependency><groupId>org.osgi</groupId><artifactId>osgi</artifactId><version>1</version><scope>provided</scope></dependency>
      <dependency><groupId>org.optional</groupId><artifactId>extra</artifactId><version>1</version><optional>true</optional></dependency>
    </dependencies>`),
  "org/lib/json-parent/2.0/json-parent-2.0.pom": pom(`
    <properties><util.version>1.2</util.version></properties>
    <dependencyManagement><dependencies>
      <dependency><groupId>org.lib</groupId><artifactId>annotations</artifactId><version>\${project.version}</version></dependency>
    </dependencies></dependencyManagement>`),
  "org/lib/bom/1.0/bom-1.0.module": "unused",
  "org/lib/util/1.0/util-1.0.pom": pom("<dependencies><dependency><groupId>org.old</groupId><artifactId>gone</artifactId><version>1</version></dependency></dependencies>"),
  "org/lib/util/1.2/util-1.2.pom": pom(""),
  "org/lib/annotations/2.0/annotations-2.0.pom": pom(""),
};

const repository = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(
  FetchHttpClient.Fetch,
  Object.assign(
    (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : `${input}`;
      const file = files[String.replace(url, "https://repo.invalid/maven/", "")];
      if (file === undefined) return Promise.resolve(new Response("Not Found", { status: 404 }));
      const text = typeof file === "string" ? Effect.succeed(file) : Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(file);
      return Effect.runPromise(Effect.map(text, (body) => new Response(body)));
    },
    { preconnect: globalThis.fetch.preconnect },
  ),
)));

const resolve = (version: string) => resolveClosure({ group: "org.game", artifact: "server", version }, "https://repo.invalid/maven");

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | HttpClient.HttpClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide([BunServices.layer, repository])));

describe("what Minestom loads", () => {
  test("is every runtime dependency once, in the highest version asked for, without what is excluded or not run", () =>
    run(Effect.gen(function* () {
      const closure = yield* resolve("1.0");
      // util 1.0 asked for org.old:gone, util 1.2 does not: the dependencies are those of the version picked.
      expect(Array.map(closure, ({ group, artifact, version, file }) => `${group}:${artifact}:${version} ${file}`)).toEqual([
        "org.game:server:1.0 server-1.0.jar",
        "org.lib:logging-jvm:1.0 logging-jvm-1.0.jar",
        "org.lib:json:2.0 json-2.0.jar",
        "org.lib:util:1.2 util-1.2.jar",
        "org.lib:annotations:2.0 annotations-2.0.jar",
      ]);
    })));

  test("fails for a version the repository does not have", () =>
    run(Effect.gen(function* () {
      const failed = yield* Effect.flip(resolve("9.9"));
      expect(failed.reason).toBe("org.game:server:9.9 is not at https://repo.invalid/maven/org/game/server/9.9/server-9.9.pom");
    })));
});

describe("versions", () => {
  test("are ordered as Gradle orders them", () => {
    const ascending = ["1.0-dev", "1.0-alpha", "1.0-beta2", "1.0-rc1", "1.0-SNAPSHOT", "1.0", "1.0.1", "1.2", "1.10", "2026.12.05a-26.2", "2026.12.06-26.2"];
    expect(sortVersions(Array.reverse(ascending))).toEqual(ascending);
    expect(sortVersions(["1.0", "1.0-rc1", "1.0-SNAPSHOT"])).toEqual(["1.0-rc1", "1.0-SNAPSHOT", "1.0"]);
  });
});
