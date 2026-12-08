/// <reference types="@minekube/minestom-types" />
import { Values } from "@minekube/runtime";
import { Conversions, type JavaValues, Schemas } from "@minekube/minestom-types/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator gave a Schema
 * (`Schemas` in `@minekube/minestom-types/schemas`): `java.util.UUID` and the enums of Minestom and Adventure.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- the converters @minekube/runtime's Values.make builds, with the signature it gives them.
export const { fromJava, toJava } = Values.make<JavaValues, typeof Schemas>(Conversions, Schemas);
