/**
 * Converts between Java values and their data form in messages, for every class a platform's generator
 * gave a Schema (`Schemas` in `@minekube/paper/schemas`, `@minekube/velocity/schemas`, …). Generic: what
 * differs per class is the generated `Conversions` table, never code here. Each platform package passes its
 * table, and how to reach a registry when its platform has them.
 */

/** How a class's values become data, as the generator writes it. */
export type Conversion =
  | { readonly _tag: "String" }
  | { readonly _tag: "Constant" }
  | { readonly _tag: "Registry"; readonly field: string };

/** A platform registry, as far as conversion uses it. */
export interface Registry {
  getKeyOrThrow(value: never): { asString(): string };
  getOrThrow(key: never): unknown;
}

interface HostClass {
  fromString(value: string): unknown;
  valueOf(value: string): unknown;
}
const java = () => (globalThis as unknown as { readonly Java: { type(name: string): unknown } }).Java;

/**
 * `fromJava` and `toJava` for a generated table: `Values` maps class names to Java values, `Data` to their
 * data forms. `registry` returns the registry a `RegistryKey` field names; platforms without registries omit it.
 */
export const make = <Values, Data extends Record<keyof Values, unknown>>(
  conversions: { readonly [K in keyof Values]: Conversion },
  registry?: (field: string) => Registry,
) => {
  const registryOf = (field: string) => {
    if (registry === undefined) throw new Error(`this platform has no registries (${field})`);
    return registry(field);
  };
  return {
    /** The data form of `value`, for a message. */
    fromJava: <K extends keyof Values & string>(className: K, value: Values[K]): Data[K] => {
      const conversion = conversions[className];
      switch (conversion._tag) {
        case "String":
          return String(value) as Data[K];
        case "Constant":
          return (value as unknown as { name(): string }).name() as Data[K];
        case "Registry":
          return registryOf(conversion.field).getKeyOrThrow(value as never).asString() as Data[K];
      }
    },
    /** The Java value `data` stands for, for a Command. */
    toJava: <K extends keyof Values & string>(className: K, data: Data[K]): Values[K] => {
      const conversion = conversions[className];
      switch (conversion._tag) {
        case "String":
          return (java().type(className) as HostClass).fromString(data as string) as Values[K];
        case "Constant":
          return (java().type(className) as HostClass).valueOf(data as string) as Values[K];
        case "Registry": {
          const key = (java().type("net.kyori.adventure.key.Key") as { key(value: string): never }).key(data as string);
          return registryOf(conversion.field).getOrThrow(key) as Values[K];
        }
      }
    },
  };
};
