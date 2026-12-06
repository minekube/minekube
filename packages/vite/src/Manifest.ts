/**
 * `dist/minekube.json`, which `vite build` (and `mk build`) writes next to the bundles: each bundle with its name,
 * platform, the platform's version it was built for, file and SHA-256, and the targets of `vite.config.ts`. Like the
 * `wrangler.json` Cloudflare's plugin writes into its output, it makes `dist/` the unit `mk deploy` uploads: what was built and tested is what goes up,
 * each file checked against its hash first. Free of Vite, so `mk` reads it without loading the project's Vite.
 */
import { BundleDigest, BundleName, PlatformVersion } from "@minekube/network/Registry";
import { Array, Effect, FileSystem, Path, Record, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Platform, Target } from "./Config.ts";

/** The manifest's name in the output directory. */
export const manifestFile = "minekube.json";

export const BuiltBundle = Schema.Struct({
  name: BundleName,
  platform: Platform,
  /** The version of its platform it was built for (`paper.version`, `velocity.version`); client bundles have none. */
  version: Schema.optionalKey(PlatformVersion),
  /** The bundle's file, relative to the manifest. */
  file: Schema.String,
  /** The SHA-256 of the file, hex: the digest the registry stores it under. */
  sha256: BundleDigest,
  bytes: Schema.Int,
}).annotate({ identifier: "BuiltBundle" });
export type BuiltBundle = typeof BuiltBundle.Type;

export const Manifest = Schema.Struct({
  bundles: Schema.Array(BuiltBundle),
  targets: Schema.Record(Schema.String, Target),
}).annotate({ identifier: "Manifest" });
export type Manifest = typeof Manifest.Type;

const ManifestJson = Schema.fromJsonString(Manifest, { space: 2 });

/** The SHA-256 of `bytes`, hex, as the registry digests a bundle. */
export const sha256 = (bytes: Uint8Array) => Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, bytes));

/** Describes the bundle `name` built into `file` (relative to `directory`). */
export const describeBundle = Effect.fn("describeBundle")(function* (directory: string, name: string, platform: Platform, version: string | undefined, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bytes = yield* fs.readFile(path.join(directory, file));
  return { name, platform, ...(version === undefined ? {} : { version }), file, sha256: yield* sha256(bytes), bytes: bytes.length } satisfies BuiltBundle;
});

/** Writes `manifest` into `directory`. */
export const write = Effect.fn("writeManifest")(function* (directory: string, manifest: Manifest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const json = yield* Schema.encodeEffect(ManifestJson)(manifest);
  yield* fs.writeFileString(path.join(directory, manifestFile), `${json}\n`);
});

export class InvalidBuild extends Schema.TaggedError<InvalidBuild, { readonly brand: unique symbol }>()("InvalidBuild", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A bundle as it lies in `dist/`, its source checked against the manifest. */
export interface Source extends BuiltBundle {
  readonly source: string;
}

/**
 * The build in `directory`: its manifest, and every bundle's source, each checked against the SHA-256 the manifest
 * names. Fails if a file is missing or changed since the build.
 */
export const read = Effect.fn("readManifest")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, manifestFile);
  if (!(yield* fs.exists(file))) return yield* InvalidBuild.make({ reason: `${file} does not exist: build the project first (mk build, or vite build)` });
  const json = yield* fs.readFileString(file);
  const manifest = yield* Schema.decodeEffect(ManifestJson)(json).pipe(
    Effect.mapError((error) => InvalidBuild.make({ reason: `${file} is no Minekube build: ${error.message}` })),
  );
  const sources = yield* Effect.forEach(manifest.bundles, (bundle) =>
    Effect.gen(function* () {
      const bundleFile = path.join(directory, bundle.file);
      const bytes = yield* fs.readFile(bundleFile).pipe(
        Effect.mapError(() => InvalidBuild.make({ reason: `${bundleFile} is missing: build the project again` })),
      );
      const digest = yield* sha256(bytes);
      if (digest !== bundle.sha256) return yield* InvalidBuild.make({ reason: `${bundleFile} changed since the build: build the project again` });
      return { ...bundle, source: new TextDecoder().decode(bytes) } satisfies Source;
    }), { concurrency: 1 });
  return { manifest, sources };
});

/** `bundles` as `mk` prints them: `arena (paper 26.3, 652 KB)`. */
export const summary = (bundles: ReadonlyArray<Pick<BuiltBundle, "name" | "platform" | "version" | "bytes">>) =>
  Array.join(Array.map(bundles, ({ name, platform, version, bytes }) => `${name} (${platform}${version === undefined ? "" : ` ${version}`}, ${(bytes / 1024).toFixed(0)} KB)`), ", ");

/** The targets as the manifest keeps them. */
export const targetsOf = (targets: Record.ReadonlyRecord<string, Target> | undefined) => targets ?? {};
