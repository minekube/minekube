/**
 * Effects for the Java calls whose obligations the generated types mark: `Throws<A, E>` for declared
 * checked exceptions, `Resource<A>` for an `AutoCloseable` the caller owns. Every other Java call stays
 * a plain call; inside an Effect, what it throws is a defect, as any bug.
 */
import { Effect, type Scope } from "effect";
import { dual } from "effect/Function";
import { java } from "./java.ts";

// The marks as `@minekube/paper-types` and `@minekube/minecraft-types` declare them; types only, the values are the Java objects.
interface Throwing<A, E> {
  readonly "~minekube/throws": { readonly value: A; readonly error: E };
}
interface Owned<A> {
  readonly "~minekube/resource": A;
}
interface Guarded {
  readonly "~minekube/guarded": true;
}

/** A Java exception the compiler would make a caller handle: a Throwable that is no RuntimeException or Error. */
const isChecked = (thrown: unknown): boolean =>
  thrown instanceof java().type("java.lang.Throwable") &&
  !(thrown instanceof java().type("java.lang.RuntimeException")) &&
  !(thrown instanceof java().type("java.lang.Error"));

// The marks are types only. At runtime the receiver is the object as given, a marked call returns the Java
// value itself, and a checked exception it throws is one the method declares, which `E` lists.
const guarded = <T>(receiver: T): T & Guarded =>
  // Guarded is a type-only mark: the receiver is the object as given.
  receiver as T & Guarded;
const call = <A, E>(run: () => Throwing<A, E> | Owned<A> | Throwing<Owned<A>, E>): Effect.Effect<A, E> =>
  // Throws and Resource are type-only marks: the call returns the Java value itself.
  Effect.sync(() => run() as A).pipe(
    // A checked exception is one the method declares, which `E` lists.
    Effect.catchDefect((thrown) => isChecked(thrown) ? Effect.fail(thrown as E) : Effect.die(thrown)),
  );

/**
 * Calls a Java method or constructor that declares checked exceptions, on `receiver` (an object, or a
 * class from `Java.type` for static methods and constructors). The exceptions become the Effect's
 * typed failure, the Java exception object itself; anything else it throws is a defect.
 *
 * ```ts
 * const created = Jvm.attempt(Files, (files) => files.createDirectories(directory)); // Effect<Path, IOException>
 * ```
 */
export const attempt: {
  <T, A, E>(run: (guarded: T & Guarded) => Throwing<A, E>): (receiver: T) => Effect.Effect<A, E>;
  <T, A, E>(receiver: T, run: (guarded: T & Guarded) => Throwing<A, E>): Effect.Effect<A, E>;
} = dual(2, <T, A, E>(receiver: T, run: (guarded: T & Guarded) => Throwing<A, E>): Effect.Effect<A, E> =>
  call(() => run(guarded(receiver))));

/**
 * Opens a Java resource the caller owns, on `receiver` as for `attempt`, and closes it when the Scope
 * closes, such as the revision's Scope when the game stops. Checked exceptions of the opening call are
 * the typed failure.
 *
 * ```ts
 * const lines = yield* Jvm.acquire(Files, (files) => files.lines(file)); // closed with the Scope
 * ```
 */
export const acquire: {
  <T, A, E>(open: (guarded: T & Guarded) => Throwing<Owned<A>, E>): (receiver: T) => Effect.Effect<A, E, Scope.Scope>;
  <T, A>(open: (guarded: T & Guarded) => Owned<A>): (receiver: T) => Effect.Effect<A, never, Scope.Scope>;
  <T, A, E>(receiver: T, open: (guarded: T & Guarded) => Throwing<Owned<A>, E>): Effect.Effect<A, E, Scope.Scope>;
  <T, A>(receiver: T, open: (guarded: T & Guarded) => Owned<A>): Effect.Effect<A, never, Scope.Scope>;
} = dual(2, <T, A, E>(receiver: T, open: (guarded: T & Guarded) => Throwing<Owned<A>, E> | Owned<A>): Effect.Effect<A, E, Scope.Scope> =>
  Effect.acquireRelease(
    call<A, E>(() => open(guarded(receiver))),
    // A failing close is a defect: the resource is gone either way, and the failure is reported.
    (resource) => Effect.sync(() => {
      if (resource instanceof java().type("java.lang.AutoCloseable")) resource.close();
    }),
  ));
