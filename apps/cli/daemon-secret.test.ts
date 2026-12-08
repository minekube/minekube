import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Option, type Path, Redacted } from "effect";
import { SecureRandom } from "effect/crypto";
import { isSecret, ownSecret, readSecret } from "./daemon-secret.ts";

/** Runs `f` with a fresh Minekube home (MINEKUBE_HOME), given to it. */
const inHome = <A, E>(f: (home: string) => Effect.Effect<A, E, FileSystem.FileSystem | SecureRandom.SecureRandom | Path.Path>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point; MINEKUBE_HOME is the home it made above.
    return yield* f(home).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ MINEKUBE_HOME: home }))));
  }).pipe(Effect.scoped, Effect.provide([BunServices.layer, SecureRandom.layerWebCrypto])));

describe("the daemon's secret", () => {
  test("is made once, readable by its user alone, and kept for the next start", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const none = yield* readSecret;
        expect(none).toEqual(Option.none());
        const made = yield* ownSecret;
        expect(Redacted.value(made)).toMatch(/^[\w-]{43}$/);
        const info = yield* fs.stat(`${home}/daemon.secret`);
        expect(info.mode & 0o777).toBe(0o600);
        const again = yield* ownSecret;
        expect(Redacted.value(again)).toBe(Redacted.value(made));
        const read = yield* readSecret;
        expect(Option.map(read, Redacted.value)).toEqual(Option.some(Redacted.value(made)));
      })
    ));

  test("is its user's alone again when its permissions were widened", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* ownSecret;
        yield* fs.chmod(`${home}/daemon.secret`, 0o644);
        yield* ownSecret;
        const info = yield* fs.stat(`${home}/daemon.secret`);
        expect(info.mode & 0o777).toBe(0o600);
      })
    ));

  test("matches only itself", () => {
    const secret = Redacted.make("the-daemon-secret");
    expect(isSecret({ given: "the-daemon-secret", secret })).toBe(true);
    expect(isSecret({ given: "the-daemon-secreT", secret })).toBe(false);
    expect(isSecret({ given: "the-daemon", secret })).toBe(false);
    expect(isSecret({ given: undefined, secret })).toBe(false);
    expect(isSecret({ given: "", secret: Redacted.make("") })).toBe(false);
  });
});
