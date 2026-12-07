// The JDK classes the hub calls that the generated types leave out, as GraalJS gives them: the types of Minestom
// cover Minestom and Adventure only.

/** A `java.nio.file.Path`, opaque here. */
interface JavaPath {
  readonly "~java.nio.file.Path": true;
}

interface FilesClass {
  readString(this: Guarded, path: JavaPath): Throws<string, { getMessage(): string | null }>;
}

declare const Java: {
  type(className: "java.lang.System"): { getenv(name: string): string | null };
  type(className: "java.nio.file.Files"): FilesClass;
  type(className: "java.nio.file.Path"): { of(first: string): JavaPath };
};

/** For the environment Kubernetes, or `mk server --login-server`, gives the hub. */
export const System = Java.type("java.lang.System");
export const Files = Java.type("java.nio.file.Files");
export const Path = Java.type("java.nio.file.Path");
