import { Schema } from "effect";

/** Why the protocol code could not be generated. */
export class CodegenFailed extends Schema.TaggedError<CodegenFailed, { readonly brand: unique symbol }>()("CodegenFailed", { message: Schema.String }) {}
