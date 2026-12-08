/**
 * A tuple says `subject` has `relation` on `object`: `network:play#member@user:alice`. Here it is as a Schema in two
 * shapes: `Tuple`, with the object and the subject as parts (what stores and the outbox keep), and `TupleText`, which
 * decodes the text form `{ object: "network:play", relation: "member", subject: "user:alice" }` to it.
 */
import { Schema } from "effect";
import { ObjectRef, ObjectText, RelationName, SubjectRef, SubjectText, formatObject, formatSubject } from "./Ref.ts";

export const Tuple = Schema.Struct({ object: ObjectRef, relation: RelationName, subject: SubjectRef }).annotate({ identifier: "Tuple" });
export type Tuple = typeof Tuple.Type;

/** A tuple as text, which decodes to `Tuple`. */
export const TupleText = Schema.Struct({ object: ObjectText, relation: RelationName, subject: SubjectText }).annotate({ identifier: "TupleText" });
export type TupleText = typeof TupleText.Encoded;

/** A tuple's key: equal for equal tuples only. */
export const key = (tuple: Tuple): string => `${formatObject(tuple.object)}#${tuple.relation}@${formatSubject(tuple.subject)}`;

/** A tuple as text, `network:play#member@user:alice`, for messages. */
export const format = key;

/** A tuple as `TupleText`. */
export const text = (tuple: Tuple): TupleText => ({ object: formatObject(tuple.object), relation: tuple.relation, subject: formatSubject(tuple.subject) });

/** What a write changed: tuples that were new, and tuples that were there. A write that changes nothing is `0` and `0`. */
export const WriteResult = Schema.Struct({ added: Schema.Int, removed: Schema.Int }).annotate({ identifier: "WriteResult" });
export type WriteResult = typeof WriteResult.Type;

/** What to add and what to delete in one write. Deletes go first; a tuple that is already there or already gone is no change. */
export const Changes = Schema.Struct({ adds: Schema.Array(Tuple), deletes: Schema.Array(Tuple) }).annotate({ identifier: "Changes" });
export type Changes = typeof Changes.Type;

/** One change a shard made, for the derived indexes: numbered in the order the shard made them. */
export const OutboxEntry = Schema.Struct({
  seq: Schema.Int,
  op: Schema.Literals(["add", "delete"]),
  tuple: Tuple,
}).annotate({ identifier: "OutboxEntry" });
export type OutboxEntry = typeof OutboxEntry.Type;
