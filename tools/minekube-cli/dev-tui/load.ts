/**
 * Loads the full-screen view only when a person at a terminal gets it: OpenTUI and its native library load with it,
 * never for an agent, CI or a pipe. Where the library cannot load (a platform without a prebuilt one, a broken
 * install), it says why once and `mk dev` shows the lines in its place.
 */
import { Config, Effect, FileSystem, Option, Schema } from "effect";

/** The view could not take the terminal: its library did not load, or the terminal refused it. */
export class TuiUnavailable extends Schema.TaggedError<TuiUnavailable, { readonly brand: unique symbol }>()("TuiUnavailable", { reason: Schema.String }) {}

/** Why `error` happened, in a line. */
export const reasonOf = (error: unknown) => (error instanceof Error ? error.message : globalThis.String(error));

/** The dynamic linker of musl for this CPU, which exists only where musl is the system's C library (Alpine). */
const muslLinker = () => `/lib/ld-musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`;

/**
 * On Linux with musl, the native library of musl: OpenTUI picks glibc's unless `OPENTUI_LIBC` says otherwise, and
 * glibc's does not load there. A value the person set stays.
 */
const chooseLibc = Effect.gen(function* () {
  const set = yield* Config.option(Config.String("OPENTUI_LIBC")).pipe(Effect.orElseSucceed(() => Option.none<string>()));
  if (process.platform !== "linux" || Option.exists(set, (value) => value !== "")) return;
  const fs = yield* FileSystem.FileSystem;
  const musl = yield* fs.exists(muslLinker()).pipe(Effect.orElseSucceed(() => false));
  // OpenTUI reads it from the environment as its native library loads, after this.
  // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the variable is OpenTUI's, read by it, not by this code.
  if (musl) process.env.OPENTUI_LIBC = "musl";
});

/** The view's module, or why it did not load. */
export const load = Effect.gen(function* () {
  yield* chooseLibc;
  return yield* Effect.tryPromise({
    try: () => import("./run.ts"),
    catch: (error) => TuiUnavailable.make({ reason: `the full-screen view did not load: ${reasonOf(error)}` }),
  });
});
