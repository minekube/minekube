/**
 * The JDK as the camera uses it beyond the generated types, which leave `java.lang.Class`,
 * `java.lang.reflect`, `java.util.Arrays`, `java.util.WeakHashMap` and `java.nio.ByteBuffer` out
 * or opaque; GraalJS has them, so this module declares the part it uses. The camera reads fields
 * and calls methods the client keeps private: what reflection hands back is `unknown` until
 * `instance` or `number` checks it.
 */
import { Array, Option } from "effect";
import { dual } from "effect/Function";

interface Field {
  setAccessible(on: boolean): void;
  get(target: unknown): unknown;
  set(target: unknown, value: unknown): void;
}

interface Method {
  getName(): string;
  getParameterCount(): number;
  setAccessible(on: boolean): void;
  invoke(target: unknown, ...args: Array<unknown>): unknown;
}

interface Reflected {
  getDeclaredField(name: string): Field;
  getDeclaredMethods(): JavaArray<Method>;
  getDeclaredConstructor(): { setAccessible(on: boolean): void; newInstance(): unknown };
}

/** The JDK's `ByteBuffer`, as far as the camera reads one. */
export interface Bytes {
  get(index: number): number;
  getFloat(index: number): number;
  getShort(index: number): number;
  limit(): number;
}

/** A Java class or interface: `instanceof` asks the JVM. */
export interface JavaType<T> {
  [Symbol.hasInstance](value: unknown): value is T;
}

declare const Java: {
  type(className: "java.lang.Class"): JavaType<Reflected>;
  type(className: "java.lang.Object"): JavaType<{ getClass(): Reflected }>;
  type(className: "java.util.Arrays"): { copyOf(array: unknown, length: number): unknown };
  type(className: "java.util.WeakHashMap"): new <K, V>() => $java.util.Map<K, V>;
  type(className: "java.nio.ByteBuffer"): JavaType<Bytes>;
  type(className: "java.util.Collection"): JavaType<Iterable<unknown>>;
  from(javaValue: unknown): Array<unknown>;
  /** `value` with the methods of its superclass, for a class `Java.extend` made. */
  super<T>(value: T): T;
};

const JavaClass = Java.type("java.lang.Class");
const JavaObject = Java.type("java.lang.Object");
const Arrays = Java.type("java.util.Arrays");
const WeakHashMap = Java.type("java.util.WeakHashMap");
const Collection = Java.type("java.util.Collection");

/** `java.nio.ByteBuffer`. */
export const ByteBuffer = Java.type("java.nio.ByteBuffer");

/** The class of a Java object, shaped as a type from `Java.type` (whose `class` is its `java.lang.Class`). */
export const classOf = (value: unknown): { readonly class: Reflected } => {
  if (!(value instanceof JavaObject)) throw new TypeError(`${String(value)} is not a Java object`);
  return { class: value.getClass() };
};

// A type from `Java.type` is no `java.lang.Class` itself: its `class` is.
const reflected = (owner: { readonly class: unknown }): Reflected => {
  if (owner.class instanceof JavaClass) return owner.class;
  throw new TypeError(`${String(owner.class)} is not a Java class`);
};

/** The field `name` declared by `owner` (a type from `Java.type`, or `classOf` a value), made accessible. */
export const field: {
  (name: string): (owner: { readonly class: unknown }) => Field;
  (owner: { readonly class: unknown }, name: string): Field;
} = dual(2, (owner: { readonly class: unknown }, name: string): Field => {
  const found = reflected(owner).getDeclaredField(name);
  found.setAccessible(true);
  return found;
});

/** The method `name` with `parameters` parameters declared by `owner`, made accessible. */
export const method: {
  (name: string, parameters: number): (owner: { readonly class: unknown }) => Method;
  (owner: { readonly class: unknown }, name: string, parameters: number): Method;
} = dual(3, (owner: { readonly class: unknown }, name: string, parameters: number): Method => {
  const found = Array.findFirst(reflected(owner).getDeclaredMethods(), (candidate) => candidate.getName() === name && candidate.getParameterCount() === parameters);
  if (Option.isNone(found)) throw new Error(`${String(owner.class)}.${name} with ${parameters} parameters is missing`);
  found.value.setAccessible(true);
  return found.value;
});

/** A new instance of the class of `value`, made with its constructor without parameters. */
export const fresh = (value: unknown): unknown => {
  const constructor = classOf(value).class.getDeclaredConstructor();
  constructor.setAccessible(true);
  return constructor.newInstance();
};

/** A map that forgets a key once nothing else holds it. */
export const weakMap = <K, V>(): $java.util.Map<K, V> => new WeakHashMap<K, V>();

/** `value` with the methods of its superclass, for a class `Java.extend` made. */
export const superOf = <T>(value: T): T => Java.super(value);

/** `value` as an instance of `type`, which `what` names in the error when it is not. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per draw and per value the camera reads each frame, where dual's dispatch is not wanted
export const instance = <T>(type: JavaType<T>, value: unknown, what: string): T => {
  if (!(value instanceof type)) throw new TypeError(`${what} is ${String(value)}, not the expected type`);
  return value;
};

/** `value` as a number (a Java number arrives as one), which `what` names in the error when it is not. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- per vertex the camera captures each frame, where dual's dispatch is not wanted
export const number = (value: unknown, what: string): number => {
  if (typeof value !== "number") throw new TypeError(`${what} is ${String(value)}, not a number`);
  return value;
};

/** The elements of a Java collection the generated types leave opaque (Guava's, fastutil's). */
export const elements: {
  (what: string): (collection: unknown) => Array<unknown>;
  (collection: unknown, what: string): Array<unknown>;
} = dual(2, (collection: unknown, what: string): Array<unknown> => [...instance(Collection, collection, what)]);

/** The first `length` numbers of a Java array of numbers, as a JS array. */
export const copyNumbers: {
  (length: number, what: string): (array: unknown) => Array<number>;
  (array: unknown, length: number, what: string): Array<number>;
} = dual(3, (array: unknown, length: number, what: string): Array<number> =>
  Array.map(Java.from(Arrays.copyOf(array, length)), (value) => number(value, what)));
