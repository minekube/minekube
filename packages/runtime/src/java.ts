/**
 * GraalJS's `Java` global, as far as this platform-free package uses it. Each platform package types all
 * of it against its generated classes; a bundle runs on one of the runtimes, where the global exists.
 */

/** A Java class or interface: `instanceof` asks the JVM. */
export interface HostClass {
  [Symbol.hasInstance](value: unknown): boolean;
}

/** `java.lang.Enum`: every constant has its `name()`. */
interface EnumClass {
  [Symbol.hasInstance](value: unknown): value is { name(): string };
}

/** A class with the static factories the value conversions call. */
interface ValueClass extends HostClass {
  fromString(value: string): unknown;
  valueOf(value: string): unknown;
}

/** `java.lang.AutoCloseable`. */
interface AutoCloseableClass {
  [Symbol.hasInstance](value: unknown): value is { close(): void };
}

declare const Java: {
  type(className: "java.lang.Enum"): EnumClass;
  type(className: "java.lang.AutoCloseable"): AutoCloseableClass;
  type(className: "net.kyori.adventure.key.Key"): { key(value: string): unknown };
  type(className: string): ValueClass;
};

/** The `Java` global; only call it on a runtime. */
export const java = () => Java;
