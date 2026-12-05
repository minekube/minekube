import { Data } from "effect";

/** Why the protocol code could not be generated. */
export class CodegenFailed extends Data.TaggedError("CodegenFailed")<{ readonly message: string }> {}
