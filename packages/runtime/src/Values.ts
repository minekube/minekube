/**
 * Converts between Java values and their data form in messages, for every class a platform's generator
 * gave a Schema (`Schemas` in `@minekube/paper-types/schemas`, `@minekube/velocity-types/schemas`, …). Generic: what
 * differs per class is the generated `Conversions` table, never code here. Each platform package passes its
 * table, and how to reach a registry when its platform has them.
 */
import { Schema } from "effect";
import { java } from "./java.ts";

/** How a class's values become data, as the generator writes it. */
export type Conversion =
  | { readonly _tag: "String" }
  | { readonly _tag: "Constant" }
  | { readonly _tag: "Registry"; readonly field: string };

/** A platform registry, as far as conversion uses it: values of the class its field names, and their keys. */
export interface Registry {
  getKeyOrThrow(value: unknown): { asString(): string };
  getOrThrow(key: unknown): unknown;
}

/**
 * `fromJava` and `toJava` for a generated table: `Values` maps class names to Java values, `schemas` to the
 * Schemas of their data forms. `registry` returns the registry a `RegistryKey` field names; platforms without
 * registries omit it.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a platform's converters from its generated tables; there is no subject to pipe.
export const make = <Values, S extends { readonly [K in keyof Values]: Schema.ConstraintDecoder<string> }>(
  conversions: { readonly [K in keyof Values]: Conversion },
  schemas: S,
  registry?: (field: string) => Registry,
) => {
  const registryOf = (field: string) => {
    if (registry === undefined) throw new Error(`this platform has no registries (${field})`);
    return registry(field);
  };
  const isInstance = <K extends keyof Values & string>(className: K, value: unknown): value is Values[K] =>
    value instanceof java().type(className);
  return {
    /** The data form of `value`, for a message. */
    fromJava: <K extends keyof Values & string>(className: K, value: Values[K]): S[K]["Type"] => {
      const conversion = conversions[className];
      const data = (() => {
        switch (conversion._tag) {
          case "String":
            return String(value);
          case "Constant":
            if (!(value instanceof java().type("java.lang.Enum"))) throw new Error(`${className} has no constants`);
            return value.name();
          case "Registry":
            return registryOf(conversion.field).getKeyOrThrow(value).asString();
        }
      })();
      // oxlint-disable-next-line effecttsgo/schema-sync -- fromJava is synchronous for games' event handlers; data that fails its generated Schema is a defect.
      return Schema.decodeSync(schemas[className])(data);
    },
    /** The Java value `data` stands for, for a Command. */
    toJava: <K extends keyof Values & string>(className: K, data: S[K]["Type"]): Values[K] => {
      const conversion = conversions[className];
      const value = (() => {
        switch (conversion._tag) {
          case "String":
            return java().type(className).fromString(data);
          case "Constant":
            return java().type(className).valueOf(data);
          case "Registry":
            return registryOf(conversion.field).getOrThrow(java().type("net.kyori.adventure.key.Key").key(data));
        }
      })();
      if (!isInstance(className, value)) throw new Error(`${data} is no ${className}`);
      return value;
    },
  };
};
