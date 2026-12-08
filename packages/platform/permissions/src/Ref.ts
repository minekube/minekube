/**
 * Names and ids. An object is `type:id`, a subject is `type:id` (one object), `type:id#relation` (a userset: everyone
 * who has the relation on that object) or `type:*` (everyone of a type, for public access).
 *
 * A type and a relation are lowercase words (`network`, `member`). An id is one to 256 printable ASCII characters
 * without a space or `#`, so it may hold `:` (an OIDC subject) or `@`; the first `:` ends the type. ASCII only, so that
 * every store orders ids the same.
 */
import { Effect, Option, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { InvalidReference } from "./Errors.ts";

/** An object type: `network`, `host`, `user`. */
export const TypeName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u)).annotate({ identifier: "TypeName" });
export type TypeName = typeof TypeName.Type;

/** A relation on a type: `member`, `can_deploy`. */
export const RelationName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u)).annotate({ identifier: "RelationName" });
export type RelationName = typeof RelationName.Type;

/** What an id may be made of: printable ASCII except space and `#`. */
const idCharacters = "[\\x21\\x22\\x24-\\x7E]";

/** An object's id; `*` is the wildcard, which only a subject may be. */
export const Id = Schema.String.check(Schema.isPattern(new RegExp(`^${idCharacters}{1,256}$`, "u"))).annotate({ identifier: "Id" });
export type Id = typeof Id.Type;

/** The id of a wildcard subject: `user:*`. */
export const wildcard = "*";

/** One object: `network:play` is `{ type: "network", id: "play" }`. */
export const ObjectRef = Schema.Struct({ type: TypeName, id: Id }).annotate({ identifier: "ObjectRef" });
export type ObjectRef = typeof ObjectRef.Type;

/** A subject: an object, a userset (`relation`) or a wildcard (`id` is `*`, no relation). */
export const SubjectRef = Schema.Struct({
  type: TypeName,
  id: Schema.String.check(Schema.isPattern(new RegExp(`^${idCharacters}{1,256}$`, "u"))),
  relation: Schema.optionalKey(RelationName),
}).annotate({ identifier: "SubjectRef" });
export type SubjectRef = typeof SubjectRef.Type;

const objectPattern = new RegExp(`^([a-z][a-z0-9_]{0,63}):(${idCharacters}{1,256})$`, "u");
const subjectPattern = new RegExp(`^([a-z][a-z0-9_]{0,63}):(${idCharacters}{1,256})(?:#([a-z][a-z0-9_]{0,63}))?$`, "u");

/** `type:id` as an object; none for a wildcard or anything not well formed. */
export const parseObject = (text: string): Option.Option<ObjectRef> => {
  const found = objectPattern.exec(text);
  const type = found?.[1];
  const id = found?.[2];
  return type === undefined || id === undefined || id === wildcard ? Option.none() : Option.some({ type, id });
};

/** `type:id`, `type:id#relation` or `type:*` as a subject; none for anything else (a wildcard has no relation). */
export const parseSubject = (text: string): Option.Option<SubjectRef> => {
  const found = subjectPattern.exec(text);
  const type = found?.[1];
  const id = found?.[2];
  const relation = found?.[3];
  if (type === undefined || id === undefined || (id === wildcard && relation !== undefined)) return Option.none();
  return Option.some(relation === undefined ? { type, id } : { type, id, relation });
};

/** `network:play`. */
export const formatObject = (object: ObjectRef): string => `${object.type}:${object.id}`;

/** `user:alice`, `group:staff#member` or `user:*`. */
export const formatSubject = (subject: SubjectRef): string =>
  subject.relation === undefined ? `${subject.type}:${subject.id}` : `${subject.type}:${subject.id}#${subject.relation}`;

/** The subject that is the object itself. */
export const subjectOf = (object: ObjectRef): SubjectRef => ({ type: object.type, id: object.id });

/** Whether a subject is a wildcard (`user:*`). */
export const isWildcard = (subject: SubjectRef): boolean => subject.id === wildcard;

/** An object as text: decodes `type:id`, encodes it back. */
export const ObjectText = Schema.String.pipe(
  Schema.decodeTo(
    Schema.toType(ObjectRef),
    SchemaTransformation.transformEffect({
      decode: (text) => Effect.fromOption(parseObject(text)).pipe(Effect.mapError(() => new SchemaIssue.InvalidValue({ message: `"${text}" is not an object: expected type:id` }))),
      encode: (object) => Effect.succeed(formatObject(object)),
    }),
  ),
).annotate({ identifier: "ObjectText" });

/** A subject as text: decodes `type:id`, `type:id#relation` or `type:*`, encodes it back. */
export const SubjectText = Schema.String.pipe(
  Schema.decodeTo(
    Schema.toType(SubjectRef),
    SchemaTransformation.transformEffect({
      decode: (text) => Effect.fromOption(parseSubject(text)).pipe(Effect.mapError(() => new SchemaIssue.InvalidValue({ message: `"${text}" is not a subject: expected type:id, type:id#relation or type:*` }))),
      encode: (subject) => Effect.succeed(formatSubject(subject)),
    }),
  ),
).annotate({ identifier: "SubjectText" });

/** An object from text, or the typed refusal. */
export const object = (text: string): Effect.Effect<ObjectRef, InvalidReference> =>
  Effect.fromOption(parseObject(text)).pipe(Effect.mapError(() => InvalidReference.make({ reference: text, reason: "expected an object as type:id" })));

/** A subject from text, or the typed refusal. */
export const subject = (text: string): Effect.Effect<SubjectRef, InvalidReference> =>
  Effect.fromOption(parseSubject(text)).pipe(Effect.mapError(() => InvalidReference.make({ reference: text, reason: "expected a subject as type:id, type:id#relation or type:*" })));
