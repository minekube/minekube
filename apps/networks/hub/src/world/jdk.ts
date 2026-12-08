// The JDK classes the world surface calls, which the generated types leave out: they cover Minestom and Adventure only.

/** A constructor or method as the JDK holds it, opaque here. */
interface MethodHandle {
  readonly "~java.lang.invoke.MethodHandle": true;
}

/** What a method handle takes and returns, opaque here. */
interface MethodType {
  readonly "~java.lang.invoke.MethodType": true;
}

declare const Java: {
  type(className: "java.lang.System"): { nanoTime(): number };
  type(className: "java.lang.Void"): { readonly TYPE: java.lang.Class<void> };
  type(className: "java.lang.Integer"): { readonly TYPE: java.lang.Class<number> };
  type(className: "java.lang.invoke.MethodType"): {
    methodType(returns: java.lang.Class<void>, ...parameters: ReadonlyArray<java.lang.Class<unknown>>): MethodType;
  };
  type(className: "java.lang.invoke.MethodHandles"): {
    publicLookup(): { findConstructor(type: java.lang.Class<unknown>, signature: MethodType): MethodHandle };
  };
  type(className: "java.lang.invoke.MethodHandleProxies"): { asInterfaceInstance<T>(type: java.lang.Class<T>, target: MethodHandle): T };
};

const System = Java.type("java.lang.System");
const Void = Java.type("java.lang.Void");
const Integer = Java.type("java.lang.Integer");
const MethodType = Java.type("java.lang.invoke.MethodType");
const MethodHandles = Java.type("java.lang.invoke.MethodHandles");
const MethodHandleProxies = Java.type("java.lang.invoke.MethodHandleProxies");

/** Milliseconds from an arbitrary start, to the nanosecond. GraalJS's `performance.now()` counts whole milliseconds. */
export const now = (): number => System.nanoTime() / 1e6;

/** Java's `int`, as a parameter's type. */
export const int = Integer.TYPE;

/**
 * The public constructor of `type` that takes `parameters`, as the functional interface `of`: Java that calls Java,
 * which the JDK makes, for an interface whose calls must not wait for the bundle thread, as a JS function's would.
 */
export const constructorAs = <T>(of: java.lang.Class<T>, type: java.lang.Class<unknown>, ...parameters: ReadonlyArray<java.lang.Class<unknown>>): T =>
  MethodHandleProxies.asInterfaceInstance(of, MethodHandles.publicLookup().findConstructor(type, MethodType.methodType(Void.TYPE, ...parameters)));
