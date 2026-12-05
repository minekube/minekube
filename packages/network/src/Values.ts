/// <reference types="@minekube/velocity" />
import { Values } from "@minekube/runtime";
import { Conversions, type Data, type JavaValues } from "@minekube/velocity/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator gave a
 * Schema (`Schemas` in `@minekube/velocity/schemas`): `java.util.UUID` and Velocity's enums.
 */
export const { fromJava, toJava } = Values.make<JavaValues, { readonly [K in keyof JavaValues]: Data<K> }>(Conversions);
