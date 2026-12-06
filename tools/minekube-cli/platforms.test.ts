/**
 * PaperMC's download service as `mk` uses it, against a fake one: the newest stable version, two downloads at once
 * into one cache, and a cached jar that changed on disk since.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, FileSystem, Layer, Path, Schema, type Scope, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { PlatformVersion } from "@minekube/network/Registry";
import paperImages from "../../apps/paper-runtime/versions.json" with { type: "json" };
import { download, hostedPaper, newestStable, type Pinned } from "./platforms.ts";

const pinned: Pinned = { project: "paper", version: "1.21.8", build: "1" };

/** A download service that answers every request with `answer`. */
const fakePaperMC = (answer: (url: URL) => Response) => {
  const fetch: typeof globalThis.fetch = Object.assign(
    (input: RequestInfo | URL) => Promise.resolve(answer(new URL(input instanceof Request ? input.url : `${input}`))),
    { preconnect: globalThis.fetch.preconnect },
  );
  return FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)));
};

const run = (paperMC: Layer.Layer<HttpClient.HttpClient>) => <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Digest.Digest | HttpClient.HttpClient | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide([BunServices.layer, Digest.layerWebCrypto, paperMC])));

/** PaperMC's version list, newest first, each with stable builds or not. */
const versions = (listed: ReadonlyArray<readonly [string, boolean]>) =>
  fakePaperMC((url) => {
    if (String.endsWith(url.pathname, "/versions")) return Response.json({ versions: Array.map(listed, ([id]) => ({ version: { id } })) });
    const stable = Array.some(listed, ([id, has]) => has && String.includes(decodeURIComponent(url.pathname), `/versions/${id}/builds`));
    return Response.json(stable ? [{ id: 1, channel: "STABLE" }] : []);
  });

/** A jar large enough that two downloads overlap, with its SHA-256, and a service that serves it, counting downloads. */
const jar = Uint8Array.from({ length: 16 * 1024 * 1024 }, (_, i) => i % 251);
const sha256 = new Bun.CryptoHasher("sha256").update(jar).digest("hex");
const serving = () => {
  const downloads = { count: 0 };
  const layer = fakePaperMC((url) => {
    if (String.endsWith(url.pathname, "/jar")) {
      downloads.count++;
      return new Response(jar);
    }
    return Response.json({ id: 1, channel: "STABLE", downloads: { "server:default": { name: "paper-1.21.8-1.jar", url: "https://fill.invalid/jar", checksums: { sha256 } } } });
  });
  return { downloads, layer };
};

const sha256Of = Effect.fn("sha256Of")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const bytes = yield* fs.readFile(file);
  return yield* digest.digestHex(Digest.sha256, bytes);
});

describe("the newest stable version", () => {
  test("is the newest with a stable build that is a version as a project names one", () =>
    run(versions([["26.4-rc-1", false], ["../../outside", true], ["26.3 final", true], ["26.3", true], ["1.21.8", true]]))(Effect.gen(function* () {
      const newest = yield* newestStable("paper");
      expect(newest).toBe("26.3");
    })));

  test("among the versions a host runs is the newest of those with a stable build, newer ones aside", () =>
    run(versions([["26.4", true], ["26.3", false], ["26.2", true], ["1.21.11", true]]))(Effect.gen(function* () {
      const newest = yield* newestStable("paper", ["26.3", "26.2", "1.21.11"]);
      expect(newest).toBe("26.2");
      const none = yield* Effect.flip(newestStable("paper", ["26.3"]));
      expect(none.message).toContain("of those a host runs: 26.3");
    })));

  test("a host runs the Paper versions CI publishes an image of, each a version as a project names one", () => {
    expect(hostedPaper).toEqual(Array.map(paperImages, ({ version }) => version));
    expect(hostedPaper.length).toBeGreaterThan(0);
    expect(Array.every(hostedPaper, Schema.is(PlatformVersion))).toBe(true);
  });

  test("fails when PaperMC names no such version", () =>
    run(versions([["../x", true]]))(Effect.gen(function* () {
      const result = yield* Effect.result(newestStable("paper"));
      expect(result._tag).toBe("Failure");
    })));
});

describe("PaperMC downloads", () => {
  test("two at once into one cache both succeed and leave the whole jar", () =>
    run(serving().layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const _ of Array.range(1, 5)) {
        const cache = yield* fs.makeTempDirectoryScoped();
        const names = yield* Effect.all([download(pinned, cache), download(pinned, cache)], { concurrency: 2 });
        expect(names).toEqual(["paper-1.21.8-1.jar", "paper-1.21.8-1.jar"]);
        const written = yield* sha256Of(path.join(cache, names[0]));
        expect(written).toBe(sha256);
        const files = yield* fs.readDirectory(cache);
        expect(Array.filter(files, String.endsWith(".download"))).toEqual([]);
      }
    })), 60_000);

  test("trust a cached jar only while it has the hash it was downloaded with", () => {
    const { downloads, layer } = serving();
    return run(layer)(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cache = yield* fs.makeTempDirectoryScoped();
      const name = yield* download(pinned, cache);
      yield* download(pinned, cache);
      expect(downloads.count).toBe(1);
      // Cut short, as by a full disk or an editor.
      yield* fs.writeFileString(path.join(cache, name), "not a jar");
      yield* download(pinned, cache);
      expect(downloads.count).toBe(2);
      const written = yield* sha256Of(path.join(cache, name));
      expect(written).toBe(sha256);
    }));
  }, 60_000);
});
