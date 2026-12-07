/**
 * The daemon's secret: random bytes in `daemon.secret` in the Minekube home, readable and writable by its own user
 * alone. The daemon listens on 127.0.0.1, where every user of the machine reaches it, and a web page through a name
 * that resolves there; what a request may do as a person's account (`mk client --account`) needs this secret, in the
 * `secretHeader`, which only the daemon's own user can read.
 */
import { Effect, FileSystem, Option, Path, Redacted } from "effect";
import { Mac, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { home } from "./installation.ts";

/** Where the secret is: `daemon.secret` in the Minekube home. */
export const secretFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const minekubeHome = yield* home;
  return path.join(minekubeHome, "daemon.secret");
});

/** The secret, if the daemon has made one. */
export const readSecret = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* Effect.flatMap(secretFile, (file) => fs.readFileString(file)).pipe(Effect.option);
  return Option.map(Option.filter(text, (secret) => secret !== ""), Redacted.make);
});

/**
 * The daemon's secret, made on its first start and kept for the next: a daemon may restart while a client of it runs.
 * Made with only its user's permissions, and given them again if they were widened.
 */
export const ownSecret = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* secretFile;
  if (!(yield* fs.exists(file))) {
    const random = yield* SecureRandom.SecureRandom;
    const bytes = yield* random.randomBytes(32);
    // `wx`: a daemon starting at the same moment keeps the one it made, and both read it below.
    yield* fs.writeFileString(file, Base64Url.encode(bytes), { flag: "wx", mode: 0o600 }).pipe(Effect.ignore);
  }
  yield* fs.chmod(file, 0o600);
  const secret = yield* fs.readFileString(file);
  return Redacted.make(secret);
});

const encoder = new TextEncoder();

/** Whether a request's `given` header is the secret, compared in constant time. */
export const isSecret = ({ given, secret }: { readonly given: string | undefined; readonly secret: Redacted.Redacted<string> }) => {
  if (given === undefined) return false;
  const expected = encoder.encode(Redacted.value(secret));
  return expected.length > 0 && Mac.timingSafeEqual(encoder.encode(given), expected);
};
