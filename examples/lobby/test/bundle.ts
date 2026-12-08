/**
 * The lobby's proxy bundle as the stack builds it (`alchemy.run.ts` places the same class): the entry that runs the
 * class's program, built with Vite as a `Bundle` resource builds it, to its source in memory.
 */
import * as Build from "@minekube/alchemy/Build";
import * as Vite from "@minekube/alchemy/Vite";
import { Effect, FileSystem, Path } from "effect";
import { Digest } from "effect/crypto";

/** The class of `proxy/velocity.ts`, which the stack names `lobby`, built for Velocity. */
export const lobbyBundle = Effect.fn("lobbyBundle")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = yield* Build.writeEntry(root, { name: "lobby", platform: "velocity", main: path.join(root, "proxy/velocity.ts") }, undefined);
  const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "lobby-bundle-" });
  yield* Vite.buildBundles({ root, outDir, bundles: { lobby: { platform: "velocity", entry } }, plugins: Build.serverPlugins }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the build's digest, as a test of the lobby needs it.
    Effect.provide(Digest.layerWebCrypto),
  );
  return yield* fs.readFileString(path.join(outDir, "lobby.js"));
}, Effect.scoped);
