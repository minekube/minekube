import { Array, Effect, Option, Schema, String } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { simple } from "./Zip.ts";

/**
 * Mojang's own metadata for a Minecraft version. Mojang serves it, and the client JAR it points to,
 * with `Access-Control-Allow-Origin: *`, so a browser reads them directly: nothing of Mojang's is
 * hosted or redistributed by us. The browser keeps the JAR it downloaded.
 */

export const manifestUrl = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

const Manifest = Schema.Struct({
  latest: Schema.Struct({ release: Schema.String }),
  versions: Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String })),
});
const Version = Schema.Struct({
  id: Schema.String,
  downloads: Schema.Struct({ client: Schema.Struct({ url: Schema.String, sha1: Schema.String, size: Schema.Int }) }),
});

export class UnknownVersion extends Schema.TaggedError<UnknownVersion, { readonly brand: unique symbol }>()("UnknownVersion", { version: Schema.String }) {}

export class CorruptJar extends Schema.TaggedError<CorruptJar, { readonly brand: unique symbol }>()("CorruptJar", { url: Schema.String, sha1: Schema.String }) {}

/** The client JAR of a Minecraft version: where it is, how big, and its SHA-1. */
export interface ClientJar {
  readonly version: string;
  readonly url: string;
  readonly sha1: string;
  readonly size: number;
}

/** The client JAR of `version`, or of the latest release when omitted. */
export const clientJar = Effect.fn("Mojang.clientJar")(function* (version?: string) {
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const manifest = yield* http.get(manifestUrl).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Manifest)), simple);
  const id = version ?? manifest.latest.release;
  const found = Array.findFirst(manifest.versions, (candidate) => candidate.id === id);
  if (Option.isNone(found)) return yield* UnknownVersion.make({ version: id });
  const entry = found.value;
  const meta = yield* http.get(entry.url).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Version)), simple);
  return { version: meta.id, ...meta.downloads.client } satisfies ClientJar;
});

/** Where the browser keeps client JARs, by URL: Mojang names each by its SHA-1, so one never changes. */
const cacheName = "minecraft-client-jars";

const sha1 = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(() => crypto.subtle.digest("SHA-1", bytes)).pipe(
    Effect.map((digest) => Array.join(Array.map(Array.fromIterable(new Uint8Array(digest)), (byte) => String.padStart(byte.toString(16), 2, "0")), "")),
  );

/**
 * The bytes of a client JAR, checked against its SHA-1. A browser downloads it once and keeps it in
 * its Cache Storage; elsewhere (Bun) it is downloaded each time.
 */
export const download = Effect.fn("Mojang.download")(function* (jar: ClientJar) {
  const cache = typeof caches === "undefined" ? undefined : yield* Effect.promise(() => caches.open(cacheName));
  const kept = cache === undefined ? undefined : yield* Effect.promise(() => cache.match(jar.url));
  if (kept !== undefined) {
    const buffer = yield* Effect.promise(() => kept.arrayBuffer());
    const bytes = new Uint8Array(buffer);
    const digest = yield* sha1(bytes);
    if (digest === jar.sha1) return bytes;
  }
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const buffer = yield* http.get(jar.url).pipe(Effect.flatMap((response) => response.arrayBuffer), simple);
  const bytes = new Uint8Array(buffer);
  const digest = yield* sha1(bytes);
  if (digest !== jar.sha1) return yield* CorruptJar.make({ url: jar.url, sha1: jar.sha1 });
  if (cache !== undefined) {
    // Only the newest version is kept: a JAR is 40 MB.
    const requests = yield* Effect.promise(() => cache.keys());
    yield* Effect.forEach(requests, (request) => Effect.promise(() => cache.delete(request)), { concurrency: 1, discard: true });
    yield* Effect.promise(() => cache.put(jar.url, new Response(bytes, { headers: { "content-type": "application/java-archive" } })));
  }
  return bytes;
});
