/**
 * The JDK classes the probe calls that the generated types leave out (most of `java.lang` and
 * `java.util.concurrent`), as GraalJS gives them.
 */
interface ThreadClass {
  currentThread(): { getName(): string };
}
interface CompletableFutureClass {
  supplyAsync<A>(supplier: () => A): { thenAccept(consumer: (value: A) => void): unknown };
}

declare const Java: {
  type(className: "java.lang.Thread"): ThreadClass;
  type(className: "java.util.concurrent.CompletableFuture"): CompletableFutureClass;
};

export const Thread = Java.type("java.lang.Thread");
export const CompletableFuture = Java.type("java.util.concurrent.CompletableFuture");
