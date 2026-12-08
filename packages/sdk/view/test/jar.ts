import { Config, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- whether tests skip is known when the module loads, before any Effect runs, and FileSystem.exists is asynchronous
import { existsSync } from "node:fs";
import * as Assets from "../src/Assets.ts";
import * as Mojang from "../src/Mojang.ts";
import * as Zip from "../src/Zip.ts";

/** The Minekube home `mk` uses: MINEKUBE_HOME, else `.dev` in the checkout, as `home` of the CLI says (read here at load, before any Effect runs). */
const minekubeHome = Effect.runSync(Config.String("MINEKUBE_HOME").pipe(Config.withDefault(`${import.meta.dir}/../../../../.dev`)));

/** The 26.3 client JAR `mk client` downloads into the Minekube home, when it is there. */
export const jar = `${minekubeHome}/minecraft/versions/26.3/26.3.jar`;
export const hasJar = existsSync(jar);

/** Serves the JAR on a free port, as Mojang serves it, and notes every request header sent. */
const serve = () => {
  const file = Bun.file(jar);
  const headers = new Set<string>();
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      requests++;
      request.headers.forEach((_, name) => headers.add(name));
      return new Response(file);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/26.3.jar`, size: file.size, headers, requests: () => requests, stop: () => server.stop(true) };
};

/** The assets of the local JAR, downloaded and read the way the browser reads Mojang's, with the requests and their headers. */
export const loadAssets = Effect.gen(function* () {
  const server = serve();
  const contents = yield* Effect.promise(() => Bun.file(jar).bytes());
  const sha1 = new Bun.CryptoHasher("sha1").update(contents).digest("hex");
  const bytes = yield* Mojang.download({ version: "26.3", url: server.url, sha1, size: server.size });
  const zip = yield* Zip.open(bytes);
  const assets = yield* Assets.read(zip, "26.3");
  yield* Effect.promise(server.stop);
  return { assets, requests: server.requests(), headers: server.headers };
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test runs these assets on their own, as its entry point, with the HTTP client the browser downloads with
}).pipe(Effect.provide(FetchHttpClient.layer));
