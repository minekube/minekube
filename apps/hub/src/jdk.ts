// The JDK classes the hub calls that the generated types leave out, as GraalJS gives them.

declare const Java: {
  type(className: "java.lang.System"): { getenv(name: string): string | null };
};

/** For the environment Kubernetes gives the hub (`infra/src/Hub.ts`). */
export const System = Java.type("java.lang.System");
