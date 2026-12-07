/// <reference types="@minekube/paper-types" />
import { Values } from "@minekube/runtime";
import { Conversions, type JavaValues, Schemas } from "@minekube/paper-types/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator
 * gave a Schema (`Schemas` in `@minekube/paper-types/schemas`), through the generated `Conversions` table.
 * Registry types use the server's registry, so call these in the server half of a game.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- both signatures come from @minekube/runtime's `Values.make`, not ours to give a data-last form
export const { fromJava, toJava } = Values.make<JavaValues, typeof Schemas>(Conversions, Schemas, (field) => {
  // This module also loads in bun test, where GraalJS's Java is missing: the classes are looked up here, on the server,
  // each time a registry value converts.
  /* oxlint-disable minekube/java-type */
  const RegistryKey = Java.type("io.papermc.paper.registry.RegistryKey");
  const RegistryAccess = Java.type("io.papermc.paper.registry.RegistryAccess");
  /* oxlint-enable minekube/java-type */
  const key: unknown = Reflect.get(RegistryKey, field);
  if (!(key instanceof RegistryKey)) throw new Error(`RegistryKey has no field ${field}`);
  return RegistryAccess.registryAccess().getRegistry(key);
});
