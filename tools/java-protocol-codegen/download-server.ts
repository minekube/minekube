import { Array, Effect, FileSystem, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientResponse } from "effect/http";
import { CodegenFailed } from "./failure";

const manifestUrl = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const HttpsUrl = Schema.String.check(Schema.isPattern(/^https:\/\/[^/\s]+\/\S+$/));
const Manifest = Schema.Struct({
  versions: Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.String, url: HttpsUrl })),
});

const VersionMetadata = Schema.Struct({
  downloads: Schema.optionalKey(Schema.Struct({
    server: Schema.optionalKey(Schema.Struct({
      url: HttpsUrl,
      size: Schema.Int.check(Schema.isGreaterThan(0)),
      sha1: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
    })),
  })),
});

function get(url: string) {
  return HttpClient.get(url).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
}

export const fetchManifest = Effect.fn(function* () {
  const response = yield* get(manifestUrl);
  return yield* HttpClientResponse.schemaBodyJson(Manifest)(response);
});

export const downloadServer = Effect.fn(function* (manifest: typeof Manifest.Type, version: string, destination: string) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const entry = Array.findFirst(manifest.versions, ({ id }) => id === version);
  if (Option.isNone(entry)) {
    return yield* CodegenFailed.make({ message: `Unknown Minecraft Java version: ${version}` });
  }

  const metadataResponse = yield* get(entry.value.url);
  const metadata = yield* HttpClientResponse.schemaBodyJson(VersionMetadata)(metadataResponse);
  const server = metadata.downloads?.server;
  if (server === undefined) {
    return yield* CodegenFailed.make({ message: `Mojang does not provide a server JAR for ${version}` });
  }

  yield* Effect.log(`Downloading the Minecraft Java ${version} server JAR from Mojang`);
  const response = yield* get(server.url);
  const body = yield* response.arrayBuffer;
  const bytes = new Uint8Array(body);
  if (bytes.byteLength !== server.size) {
    return yield* CodegenFailed.make({ message: `Minecraft ${version} server JAR size does not match Mojang's metadata` });
  }
  const sha1 = yield* digest.digestHex(Digest.sha1, bytes);
  if (sha1 !== server.sha1) {
    return yield* CodegenFailed.make({ message: `Minecraft ${version} server JAR SHA-1 does not match Mojang's metadata` });
  }
  yield* fs.writeFile(destination, bytes);
});
