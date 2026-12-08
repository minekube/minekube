/** Plugin API jars from a Maven repository, against a fake one: checked by the checksum the repository publishes. */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Layer, Path, type Scope, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { pluginJar } from "./maven.ts";

const jar = new TextEncoder().encode("the plugin's API");
const hex = (algorithm: string) => new Bun.CryptoHasher(algorithm === "sha1" ? "sha1" : algorithm === "sha256" ? "sha256" : "sha512").update(jar).digest("hex");

/** A repository at https://repo.invalid that has the jar and the checksums `published` gives, requests counted. */
const repository = (published: Readonly<Record<string, string>>) => {
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : `${input}`;
      requests.push(url);
      if (String.endsWith(url, "/net/luckperms/api/5.5/api-5.5.jar")) return Promise.resolve(new Response(jar));
      const extension = Array.lastNonEmpty(String.split(url, "."));
      const checksum = published[extension];
      return Promise.resolve(checksum === undefined ? new Response("Not Found", { status: 404 }) : new Response(`${checksum}  api-5.5.jar\n`));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { requests, layer: FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))) };
};

const run = (layer: Layer.Layer<HttpClient.HttpClient>) => <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Digest.Digest | HttpClient.HttpClient | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide([BunServices.layer, Digest.layerWebCrypto, layer])));

const plugin = { maven: "net.luckperms:api:5.5", repository: "https://repo.invalid/maven" };

describe("plugin API jars", () => {
  test("come from the repository, checked by its strongest checksum, and once", () => {
    const { requests, layer } = repository({ sha512: hex("sha512"), sha1: hex("sha1") });
    return run(layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cache = yield* fs.makeTempDirectoryScoped();
      const file = yield* pluginJar(plugin, cache);
      expect(file).toBe(path.join(cache, "net.luckperms/api-5.5.jar"));
      const written = yield* fs.readFileString(file);
      expect(written).toBe("the plugin's API");
      expect(requests).toEqual(["https://repo.invalid/maven/net/luckperms/api/5.5/api-5.5.jar", "https://repo.invalid/maven/net/luckperms/api/5.5/api-5.5.jar.sha512"]);
      yield* pluginJar(plugin, cache);
      expect(requests.length).toBe(2);
    }));
  });

  test("take a SHA-1 where the repository publishes nothing stronger", () =>
    run(repository({ sha1: hex("sha1") }).layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cache = yield* fs.makeTempDirectoryScoped();
      const file = yield* pluginJar(plugin, cache);
      const there = yield* fs.exists(file);
      expect(there).toBe(true);
    })));

  test("are refused when the checksum differs", () =>
    run(repository({ sha256: hex("sha1") }).layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cache = yield* fs.makeTempDirectoryScoped();
      const result = yield* Effect.result(pluginJar(plugin, cache));
      expect(result._tag).toBe("Failure");
      const left = yield* fs.readDirectory(cache, { recursive: true });
      expect(left).toEqual([]);
    })));

  test("are refused when the repository publishes no checksum", () =>
    run(repository({}).layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cache = yield* fs.makeTempDirectoryScoped();
      const result = yield* Effect.result(pluginJar(plugin, cache));
      expect(result._tag).toBe("Failure");
    })));
});
