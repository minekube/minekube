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
  const RegistryKey = Java.type("io.papermc.paper.registry.RegistryKey");
  const key: unknown = Reflect.get(RegistryKey, field);
  if (!(key instanceof RegistryKey)) throw new Error(`RegistryKey has no field ${field}`);
  return Java.type("io.papermc.paper.registry.RegistryAccess").registryAccess().getRegistry(key);
});
