/**
 * What `mk` downloads into its cache, from a local server: an archive two installs unpack at the same time, a
 * cached file cut short and fetched again, one in the cache used with no server at all, and a download longer than
 * its manifest says, stopped.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Effect, Exit, FileSystem, Path, type Scope } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fetchVerified, installArchive } from "./installation.ts";

const hex = (algorithm: "sha256" | "sha512", bytes: Uint8Array) => new Bun.CryptoHasher(algorithm).update(bytes).digest("hex");

/** Serves `bytes` at every path, in 64 KiB chunks 5 ms apart, so two downloads of it overlap; until the scope closes. */
const served = (bytes: Uint8Array) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
          let offset = 0;
          const body = new ReadableStream<Uint8Array>({
            pull: (controller) =>
              Bun.sleep(5).then(() => {
                if (offset >= bytes.length) return controller.close();
                controller.enqueue(bytes.subarray(offset, offset + 65_536));
                offset += 65_536;
              }),
          });
          return new Response(body);
        },
      })
    ),
    (server) => Effect.promise(() => server.stop(true)),
  ).pipe(Effect.map((server) => `http://127.0.0.1:${server.port}`));

/** A `.tar.gz` holding `tool/bin/tool`, 1 MiB of random bytes, and the directory it was made in. */
const archive = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-archive-" });
  yield* fs.makeDirectory(path.join(directory, "tool/bin"), { recursive: true });
  yield* fs.writeFile(path.join(directory, "tool/bin/tool"), crypto.getRandomValues(new Uint8Array(1_048_576)));
  const file = path.join(directory, "tool.tar.gz");
  yield* spawner.exitCode(ChildProcess.make("tar", ["-czf", file, "-C", directory, "tool"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
  return yield* fs.readFile(file);
});

const unreachable = Effect.die("the cache should have had it");

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | HttpClient.HttpClient | Scope.Scope>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer])));

describe("the cache", () => {
  test("two installs of one archive at the same time both end with it whole", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bytes = yield* archive;
      const base = yield* served(bytes);
      const cache = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-cache-" });
      const target = path.join(cache, "tool-1");
      const install = installArchive({
        what: "tool 1",
        url: `${base}/tool.tar.gz`,
        checksum: { sha512: hex("sha512", bytes) },
        size: bytes.length,
        target,
        ready: "tool",
        inside: (unpacked) => Effect.succeed(path.join(unpacked, "tool/bin")),
      });
      const both = yield* Effect.all([install, install], { concurrency: 2 });
      const left = yield* fs.readDirectory(cache);
      const tool = yield* fs.stat(path.join(target, "tool"));
      expect(both).toEqual([path.join(target, "tool"), path.join(target, "tool")]);
      expect(left).toEqual(["tool-1"]);
      expect(Number(tool.size)).toBe(1_048_576);
    })), 30_000);

  test("a cached file cut short is fetched again, and a whole one needs no server", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bytes = crypto.getRandomValues(new Uint8Array(300_000));
      const base = yield* served(bytes);
      const cache = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-cache-" });
      const file = path.join(cache, "file");
      const checksum = { sha256: hex("sha256", bytes) };
      yield* fs.writeFile(file, bytes.subarray(0, 1000));
      yield* fetchVerified("the file", Effect.succeed(`${base}/file`), file, checksum, bytes.length);
      const fetched = yield* fs.readFile(file);
      yield* fetchVerified("the file", unreachable, file, checksum, bytes.length);
      expect(hex("sha256", fetched)).toBe(checksum.sha256);
    })), 30_000);

  test("a download longer than its size stops, and leaves nothing behind", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bytes = crypto.getRandomValues(new Uint8Array(300_000));
      const base = yield* served(bytes);
      const cache = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-cache-" });
      const exit = yield* Effect.exit(fetchVerified("the file", Effect.succeed(`${base}/file`), path.join(cache, "file"), { sha256: hex("sha256", bytes) }, 100_000));
      const left = yield* fs.readDirectory(cache);
      const error = Exit.findErrorOption(exit);
      expect(error._tag === "Some" ? error.value._tag : "succeeded").toBe("DownloadFailed");
      expect(left).toEqual([]);
    })), 30_000);
});
