/**
 * The JDK classes the probe calls that the generated types leave out (most of `java.lang` and
 * `java.util.concurrent`), as GraalJS gives them.
 */
interface ThreadClass {
  currentThread(): { getName(): string };
}
interface SystemClass {
  getenv(name: string): string | null;
  getProperty(name: string): string | null;
}
interface CompletableFutureClass {
  supplyAsync<A>(supplier: () => A): java.util.concurrent.CompletableFuture<A>;
}

declare const Java: {
  type(className: "java.lang.Thread"): ThreadClass;
  type(className: "java.lang.System"): SystemClass;
  type(className: "java.util.concurrent.CompletableFuture"): CompletableFutureClass;
};

export const Thread = Java.type("java.lang.Thread");
export const System = Java.type("java.lang.System");
export const CompletableFuture = Java.type("java.util.concurrent.CompletableFuture");
