import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { existsSync } from "node:fs";
import * as Assets from "../src/Assets.ts";
import * as Zip from "../src/Zip.ts";

/** The 26.3 client JAR `mk client` downloads, when it is there. */
export const jar = `${import.meta.dir}/../../../.dev/minecraft/versions/26.3/26.3.jar`;
export const hasJar = existsSync(jar);

/** Serves the JAR on a free port with Range support, as Mojang serves it, and counts the ranges asked for. */
const serve = () => {
  const file = Bun.file(jar);
  const ranges: Array<string> = [];
  const headers = new Set<string>();
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      request.headers.forEach((_, name) => headers.add(name));
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
      if (range === null) return new Response(file);
      ranges.push(range[0]);
      const start = Number(range[1]), end = Number(range[2]) + 1;
      return new Response(file.slice(start, end), { status: 206, headers: { "content-range": `bytes ${start}-${end - 1}/${file.size}` } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/26.3.jar`, size: file.size, ranges, headers, stop: () => server.stop(true) };
};

/** The assets of the local JAR, read the way the browser reads Mojang's, how many range requests that took, and every request header sent. */
export const loadAssets = Effect.gen(function* () {
  const server = serve();
  const archive = yield* Zip.open(server.url, server.size);
  const assets = yield* Assets.read(archive, "26.3");
  server.stop();
  return { assets, requests: server.ranges.length, headers: server.headers };
}).pipe(Effect.provide(FetchHttpClient.layer));
