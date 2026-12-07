// The JDK's clock, which the generated types leave out: GraalJS's `performance.now()` counts whole milliseconds, too
// coarse for what a commit costs.

declare const Java: {
  type(className: "java.lang.System"): { nanoTime(): number };
};

const System = Java.type("java.lang.System");

/** Milliseconds from an arbitrary start, to the nanosecond. */
export const now = (): number => System.nanoTime() / 1e6;
