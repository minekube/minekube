/// <reference types="@minekube/paper" />
import { Conversions, type Data, type JavaValues } from "@minekube/paper/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator
 * gave a Schema (`Schemas` in `@minekube/paper/schemas`). Generic: what differs per class is the
 * generated `Conversions` table, never code here. Registry types use the server's registry, so
 * call these in the server half of a game.
 */

const registry = (field: string) => {
  const keys = Java.type("io.papermc.paper.registry.RegistryKey") as unknown as Record<string, io.papermc.paper.registry.RegistryKey>;
  return Java.type("io.papermc.paper.registry.RegistryAccess").registryAccess().getRegistry(keys[field]!);
};

/** The data form of `value`, for a message. */
export const fromJava = <K extends keyof JavaValues>(className: K, value: JavaValues[K]): Data<K> => {
  const conversion = Conversions[className];
  switch (conversion._tag) {
    case "String":
      return String(value) as Data<K>;
    case "Constant":
      return (value as unknown as { name(): string }).name() as Data<K>;
    case "Registry":
      return registry(conversion.field).getKeyOrThrow(value).asString() as Data<K>;
  }
};

/** The Java value `data` stands for, for a Command. */
export const toJava = <K extends keyof JavaValues>(className: K, data: Data<K>): JavaValues[K] => {
  const conversion = Conversions[className];
  const type = Java.type(className) as unknown as { fromString(value: string): unknown; valueOf(value: string): unknown };
  switch (conversion._tag) {
    case "String":
      return type.fromString(data as string) as JavaValues[K];
    case "Constant":
      return type.valueOf(data as string) as JavaValues[K];
    case "Registry":
      return registry(conversion.field).getOrThrow(Java.type("net.kyori.adventure.key.Key").key(data as string)) as JavaValues[K];
  }
};
