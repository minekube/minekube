/**
 * How the engine refuses. Every failure is typed, so a caller maps each to its own answer (a 400, a 403, a retry):
 * `InvalidReference` and `ModelViolation` are the caller's input, `LimitExceeded` is a bound the engine holds itself to,
 * `StoreError` is a shard or the index failing.
 */
import { Schema } from "effect";

/** A type, an id, an object or a subject that is not well formed: `network:play`, `group:staff#member`, `user:*`. */
export class InvalidReference extends Schema.TaggedError<InvalidReference, { readonly brand: unique symbol }>()("InvalidReference", {
  reference: Schema.String,
  reason: Schema.String,
}) {}

/** A tuple, check or list that names a type, a relation or a subject the model does not allow. */
export class ModelViolation extends Schema.TaggedError<ModelViolation, { readonly brand: unique symbol }>()("ModelViolation", {
  reason: Schema.String,
}) {}

/** The bound an operation ran into: `depth` of nested relations, store `reads`, `results` listed, tuples per `writes`. */
export const Bound = Schema.Literals(["depth", "reads", "results", "writes"]).annotate({ identifier: "Bound" });
export type Bound = typeof Bound.Type;

/** An operation hit a bound (`Limits`): it is refused rather than answered from part of the data. */
export class LimitExceeded extends Schema.TaggedError<LimitExceeded, { readonly brand: unique symbol }>()("LimitExceeded", {
  bound: Bound,
  max: Schema.Finite,
}) {}

/** A shard, the outbox or the reverse index failed (a storage error, an unreachable Durable Object). */
export class StoreError extends Schema.TaggedError<StoreError, { readonly brand: unique symbol }>()("StoreError", {
  operation: Schema.String,
  error: Schema.Unknown,
}) {}
