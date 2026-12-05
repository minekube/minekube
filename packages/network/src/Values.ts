/// <reference types="@minekube/velocity" />
import { Values } from "@minekube/runtime";
import { Conversions, type JavaValues, Schemas } from "@minekube/velocity/schemas";

/**
 * Converts between Java values and their data form in messages, for every class the generator gave a
 * Schema (`Schemas` in `@minekube/velocity/schemas`): `java.util.UUID` and Velocity's enums.
 */
export const { fromJava, toJava } = Values.make<JavaValues, typeof Schemas>(Conversions, Schemas);
