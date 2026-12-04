import { Data, Effect, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { simple } from "./Zip.ts";

/**
 * Mojang's own metadata for a Minecraft version. Mojang serves it, and the client JAR it points to,
 * with `Access-Control-Allow-Origin: *`, so a browser reads them directly: nothing of Mojang's is
 * hosted or redistributed by us.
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

export class UnknownVersion extends Data.TaggedError("UnknownVersion")<{ readonly version: string }> {}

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
  const entry = manifest.versions.find((candidate) => candidate.id === id);
  if (entry === undefined) return yield* new UnknownVersion({ version: id });
  const meta = yield* http.get(entry.url).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Version)), simple);
  return { version: meta.id, ...meta.downloads.client } satisfies ClientJar;
});
