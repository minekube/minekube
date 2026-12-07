/**
 * The Minecraft EULA on this machine: never accepted for someone who cannot be asked, remembered once accepted with
 * the date and the EULA's address, and forgotten again by mk eula revoke.
 */
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Path } from "effect";
import { BunServices } from "@effect/platform-bun";
import { ensureEula, eulaAccepted, eulaUrl, forgetEula } from "./eula.ts";
import { home } from "./installation.ts";

/** Runs `effect` with a Minekube home of its own, as a pipe runs mk: nobody to ask. */
const inHome = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "mk-eula-" });
    return yield* effect.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ MINEKUBE_HOME: directory })));
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each case is an entry point with a home of its own.
    Effect.provide(BunServices.layer),
  ));

describe("the Minecraft EULA", () => {
  test("is not accepted for someone who cannot be asked, without the flag", () =>
    inHome(Effect.all([ensureEula(false), eulaAccepted], { concurrency: 1 })).then((result) => expect(result).toEqual([false, false])));

  test("--accept-eula accepts it and the machine remembers when, until revoked", () =>
    inHome(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const flagged = yield* ensureEula(true);
      const later = yield* ensureEula(false);
      const directory = yield* home;
      const remembered = yield* fs.readFileString(path.join(directory, "eula.json"));
      const forgotten = yield* forgetEula;
      const after = yield* ensureEula(false);
      return { flagged, later, remembered, forgotten, after };
    })).then((result) => {
      expect(result).toMatchObject({ flagged: true, later: true, forgotten: true, after: false });
      expect(result.remembered).toMatch(new RegExp(`^\\{"acceptedAt":"\\d{4}-\\d\\d-\\d\\dT[^"]+","url":"${eulaUrl}"\\}\\n$`));
    }));
});
