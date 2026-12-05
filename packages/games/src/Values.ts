/// <reference types="@minekube/paper" />
import { Values } from "@minekube/runtime";
import { Conversions, type Data, type JavaValues } from "@minekube/paper/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator
 * gave a Schema (`Schemas` in `@minekube/paper/schemas`), through the generated `Conversions` table.
 * Registry types use the server's registry, so call these in the server half of a game.
 */
export const { fromJava, toJava } = Values.make<JavaValues, { readonly [K in keyof JavaValues]: Data<K> }>(Conversions, (field) => {
  const keys = Java.type("io.papermc.paper.registry.RegistryKey") as unknown as Record<string, io.papermc.paper.registry.RegistryKey>;
  return Java.type("io.papermc.paper.registry.RegistryAccess").registryAccess().getRegistry(keys[field]!) as unknown as Values.Registry;
});
