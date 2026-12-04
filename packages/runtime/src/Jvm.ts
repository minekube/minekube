/**
 * Effects for the Java calls whose obligations the generated types mark: `Throws<A, E>` for declared
 * checked exceptions, `Resource<A>` for an `AutoCloseable` the caller owns. Every other Java call stays
 * a plain call; inside an Effect, what it throws is a defect, as any bug.
 */
import { Effect, type Scope } from "effect";

// The marks as `@minekube/paper` and `@minekube/minecraft` declare them; types only, the values are the Java objects.
interface Throwing<A, E> {
  readonly "~minekube/throws": { readonly value: A; readonly error: E };
}
interface Owned<A> {
  readonly "~minekube/resource": A;
}
interface Guarded {
  readonly "~minekube/guarded": true;
}

interface HostClass {
  [Symbol.hasInstance](value: unknown): boolean;
}
const hostClass = (name: string): HostClass =>
  (globalThis as unknown as { readonly Java: { type(name: string): HostClass } }).Java.type(name);

/** A Java exception the compiler would make a caller handle: a Throwable that is no RuntimeException or Error. */
const isChecked = (thrown: unknown): boolean =>
  thrown instanceof hostClass("java.lang.Throwable") &&
  !(thrown instanceof hostClass("java.lang.RuntimeException")) &&
  !(thrown instanceof hostClass("java.lang.Error"));

const call = <A, E>(run: () => unknown): Effect.Effect<A, E> =>
  Effect.try({ try: () => run() as A, catch: (thrown) => thrown }).pipe(
    Effect.catch((thrown) => isChecked(thrown) ? Effect.fail(thrown as E) : Effect.die(thrown)),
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
export const attempt = <T, A, E>(receiver: T, run: (guarded: T & Guarded) => Throwing<A, E>): Effect.Effect<A, E> =>
  call(() => run(receiver as T & Guarded));

/**
 * Opens a Java resource the caller owns, on `receiver` as for `attempt`, and closes it when the Scope
 * closes, such as the revision's Scope when the game stops. Checked exceptions of the opening call are
 * the typed failure.
 *
 * ```ts
 * const lines = yield* Jvm.acquire(Files, (files) => files.lines(file)); // closed with the Scope
 * ```
 */
export function acquire<T, A, E>(receiver: T, open: (guarded: T & Guarded) => Throwing<Owned<A>, E>): Effect.Effect<A, E, Scope.Scope>;
export function acquire<T, A>(receiver: T, open: (guarded: T & Guarded) => Owned<A>): Effect.Effect<A, never, Scope.Scope>;
export function acquire<T, A, E>(receiver: T, open: (guarded: T & Guarded) => unknown): Effect.Effect<A, E, Scope.Scope> {
  return Effect.acquireRelease(
    call<A, E>(() => open(receiver as T & Guarded)),
    // A failing close is a defect: the resource is gone either way, and the failure is reported.
    (resource) => Effect.sync(() => (resource as { close?: () => void } | null)?.close?.()),
  );
}
