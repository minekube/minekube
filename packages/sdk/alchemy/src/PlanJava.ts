/**
 * `Java` as a stack sees it: nothing. A bundle's module runs in the stack's process too (the stack imports its class
 * to plan it), where no JVM hosts it, so a game keeps `Java.type("...")` at its module's top level, as everywhere.
 * Importing `@minekube/alchemy` installs an inert `Java` unless one exists (GraalJS has one; so has a test that
 * installed a fake): every lookup, call and construction gives the same inert value, and nothing reads a real one,
 * as nothing JVM runs at plan: a program's `host.run(...)` only registers what runs on the server.
 */

/** A value that answers every property, call and construction with itself, and is never a promise. */
const inert: object = new Proxy(function inert() {}, {
  get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : inert),
  apply: () => inert,
  construct: () => inert,
});

/** Installs the inert `Java` where none exists. */
export const installInertJava = () => {
  if (!Reflect.has(globalThis, "Java")) Reflect.set(globalThis, "Java", inert);
};

installInertJava();
