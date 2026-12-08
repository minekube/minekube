/**
 * The engine: `check`, `listObjects`, `listSubjects`, `read` and `write` over a model, typed by it.
 *
 * ```ts
 * const engine = yield* Engine.make(model); // needs the TupleStore and ReverseIndex services
 * yield* engine.write({ adds: [{ object: "network:play", relation: "admin", subject: "user:alice" }] });
 * const allowed = yield* engine.check("network:play", "member", "user:alice"); // true: admin implies member
 * ```
 *
 * What the model does not allow does not compile: an object type, a relation or a subject it does not name, a subject
 * type a relation does not take (`write`), or one that cannot have it (`check`). Ids that arrive as text (a request)
 * go through `untyped`, which holds them to the model as the caller's input: `InvalidReference` for what is not an id,
 * `ModelViolation` for what the model does not allow.
 *
 * Contextual tuples hold for one call only, as if a shard had them: a verified token becomes
 * `oidc_rule:ci#match@principal:<sub>` for the check of that request, so prefix matching stays with the identity and the
 * stored tuples stay exact. They are checked against the model like stored ones, taken into every traversal of the call,
 * and never written: not to a shard, not to an outbox.
 *
 * `write` across shards is one atomic write per shard, not one for all. Every write is idempotent, so a write that failed
 * on one shard is repeated as it is.
 */
import { Array, Context, Effect, Layer, MutableRef, Option, Record, String } from "effect";
import { type Base, type Evaluation, type Limits, type Slice, check, defaultLimits, evaluation } from "./Check.ts";
import type { InvalidReference, StoreError } from "./Errors.ts";
import { InvalidReference as InvalidReferenceError, LimitExceeded, ModelViolation } from "./Errors.ts";
import { listObjects, listSubjects } from "./List.ts";
import type { Askable, Definition, Model, ObjectText, Relation, SubjectType, Type, TypeOf, Writable } from "./Model.ts";
import * as Ref from "./Ref.ts";
import { ReverseIndex } from "./ReverseIndex.ts";
import { type Shard, TupleStore } from "./TupleStore.ts";
import { type Changes, type Tuple, TupleText, type WriteResult, text } from "./Tuple.ts";

export { defaultLimits };
export type { Limits };

/** Why an operation of the engine failed. */
export type EngineError = InvalidReference | ModelViolation | LimitExceeded | StoreError;

/** A tuple the model allows: a relation of a type with a subject it takes. */
export type TupleOf<D> = {
  [T in Type<D>]: {
    [R in Relation<D, T>]: { readonly object: `${T}:${string}`; readonly relation: R; readonly subject: Writable<D, T, R> };
  }[Relation<D, T>];
}[Type<D>];

/** One check, as text. */
export interface Question {
  readonly object: string;
  readonly relation: string;
  readonly subject: string;
}

/** What one call may set. */
export interface CallOptions<D> {
  /** Tuples that hold for this call only, never stored. */
  readonly contextual?: ReadonlyArray<TupleOf<D>>;
  /** Bounds for this call, over the engine's. */
  readonly limits?: Partial<Limits>;
}

/** What one untyped call may set: contextual tuples as text. */
export interface UntypedCallOptions {
  readonly contextual?: ReadonlyArray<TupleText>;
  readonly limits?: Partial<Limits>;
}

/** Tuples to add and to delete as text. */
export interface UntypedChanges {
  readonly adds?: ReadonlyArray<TupleText>;
  readonly deletes?: ReadonlyArray<TupleText>;
}

/** Which tuples of one object to read: text, as a request carries them. */
export interface ReadQuery {
  readonly object: string;
  readonly relation?: string;
  readonly subject?: string;
  readonly limit?: number;
  /** The `next` of the page before. */
  readonly after?: string;
}

export interface ReadPage {
  readonly tuples: ReadonlyArray<TupleText>;
  readonly next?: string;
}

/** The same operations on ids as text: nothing is known statically, everything is held to the model as it runs. */
export interface UntypedEngine {
  readonly checkMany: (checks: ReadonlyArray<Question>, options?: UntypedCallOptions) => Effect.Effect<ReadonlyArray<boolean>, EngineError>;
  readonly check: (object: string, relation: string, subject: string, options?: UntypedCallOptions) => Effect.Effect<boolean, EngineError>;
  readonly listObjects: (type: string, relation: string, subject: string, options?: UntypedCallOptions) => Effect.Effect<ReadonlyArray<Ref.ObjectRef>, EngineError>;
  readonly listSubjects: (object: string, relation: string, subjectType: string, options?: UntypedCallOptions) => Effect.Effect<ReadonlyArray<Ref.SubjectRef>, EngineError>;
  readonly write: (changes: UntypedChanges, options?: { readonly limits?: Partial<Limits> }) => Effect.Effect<WriteResult, EngineError>;
  readonly read: (query: ReadQuery) => Effect.Effect<ReadPage, EngineError>;
}

export interface Engine<D extends Definition> {
  readonly model: Model<D>;
  /** Whether `subject` has `relation` on `object`: `true` for an allow. The shards of the objects it reaches are read. */
  readonly check: <const O extends ObjectText<D>, const R extends Relation<D, TypeOf<D, O>>>(
    object: O,
    relation: R,
    subject: Askable<D, TypeOf<D, O>, R>,
    options?: CallOptions<D>,
  ) => Effect.Effect<boolean, EngineError>;
  /** A question for `checkMany`, held to the model as `check` is: the object, relation and subject, as text. */
  readonly ask: <const O extends ObjectText<D>, const R extends Relation<D, TypeOf<D, O>>>(object: O, relation: R, subject: Askable<D, TypeOf<D, O>, R>) => Question;
  /** Several checks in one call, answered in order: they share what they read (an object is read once for all of them), and the contextual tuples, the bounds and the reads budget are the call's. */
  readonly checkMany: (questions: ReadonlyArray<Question>, options?: CallOptions<D>) => Effect.Effect<ReadonlyArray<boolean>, EngineError>;
  /**
   * The objects of `type` on which `subject` has `relation`, sorted. Candidates come from the reverse index and each is
   * checked, so a revoke is seen at once and a grant the index has not received yet is not.
   */
  readonly listObjects: <const T extends Type<D>, const R extends Relation<D, T>>(
    type: T,
    relation: R,
    subject: Askable<D, T, R>,
    options?: CallOptions<D>,
  ) => Effect.Effect<ReadonlyArray<`${T}:${string}`>, EngineError>;
  /** The subjects of `subjectType` that have `relation` on `object`, sorted: `user:alice`, or `user:*` for everyone. */
  readonly listSubjects: <const O extends ObjectText<D>, const R extends Relation<D, TypeOf<D, O>>, const S extends SubjectType<D, TypeOf<D, O>, R>>(
    object: O,
    relation: R,
    subjectType: S,
    options?: CallOptions<D>,
  ) => Effect.Effect<ReadonlyArray<`${S}:${string}`>, EngineError>;
  /** Adds and deletes tuples, deletes first. Idempotent; the result counts what changed. */
  readonly write: (
    changes: { readonly adds?: ReadonlyArray<TupleOf<D>>; readonly deletes?: ReadonlyArray<TupleOf<D>> },
    options?: { readonly limits?: Partial<Limits> },
  ) => Effect.Effect<WriteResult, EngineError>;
  /** The tuples of one object, in pages. */
  readonly read: (query: ReadQuery) => Effect.Effect<ReadPage, EngineError>;
  readonly untyped: UntypedEngine;
}

const relationPattern = /^[a-z][a-z0-9_]{0,63}$/u;

const violation = (reason: string) => ModelViolation.make({ reason });

/** A tuple from its text, held to the shapes ids and relations have. */
const parseTuple = (input: TupleText): Effect.Effect<Tuple, InvalidReference> =>
  Effect.gen(function* () {
    const object = yield* Ref.object(input.object);
    const subject = yield* Ref.subject(input.subject);
    if (!relationPattern.test(input.relation)) return yield* InvalidReferenceError.make({ reference: input.relation, reason: "expected a relation: lowercase letters, digits and _" });
    return { object, relation: input.relation, subject };
  });

/** A tuple the model allows. */
const allowedTuple = (model: Model, tuple: Tuple): Effect.Effect<Tuple, ModelViolation> =>
  Option.match(model.refusal(tuple.object.type, tuple.relation, tuple.subject), {
    onNone: () => Effect.succeed(tuple),
    onSome: (reason) => Effect.fail(violation(`${text(tuple).object}#${tuple.relation}@${text(tuple).subject}: ${reason}`)),
  });

const byShard = (entries: ReadonlyArray<{ readonly shard: Shard; readonly adds: ReadonlyArray<Tuple>; readonly deletes: ReadonlyArray<Tuple> }>) =>
  Array.map(
    Record.values(Array.groupBy(entries, (entry) => entry.shard.id)),
    (group): { readonly shard: Shard; readonly changes: Changes } => ({
      shard: group[0].shard,
      changes: { adds: Array.flatMap(group, (entry) => entry.adds), deletes: Array.flatMap(group, (entry) => entry.deletes) },
    }),
  );

/** The untyped engine over a model and the store. */
const untyped = (model: Model, store: TupleStore["Service"], index: ReverseIndex["Service"], defaults: Limits): UntypedEngine => {
  const call = (options: UntypedCallOptions | undefined): Effect.Effect<Base, EngineError> =>
    Effect.gen(function* () {
      const parsed = yield* Effect.forEach(options?.contextual ?? [], parseTuple, { concurrency: 1 });
      const contextual = yield* Effect.forEach(parsed, (tuple) => allowedTuple(model, tuple), { concurrency: 1 });
      return { model, store, limits: { ...defaults, ...options?.limits }, contextual, reads: MutableRef.make(0), slices: new Map<string, Slice>() };
    });

  /** An object of the model and a relation it has. */
  const asked = (object: string, relation: string): Effect.Effect<Ref.ObjectRef, EngineError> =>
    Effect.gen(function* () {
      const parsed = yield* Ref.object(object);
      if (Option.isNone(model.relation(parsed.type, relation))) return yield* violation(`${parsed.type} has no relation ${relation}`);
      return parsed;
    });

  /** A subject a check may name: an object of a type of the model, or a userset of it. Not a wildcard. */
  const askedSubject = (text: string): Effect.Effect<Ref.SubjectRef, EngineError> =>
    Effect.gen(function* () {
      const subject = yield* Ref.subject(text);
      if (Ref.isWildcard(subject)) return yield* violation(`${text}: a check names one subject, not everyone`);
      if (!Array.contains(model.types, subject.type)) return yield* violation(`${subject.type} is no type of the model`);
      if (subject.relation !== undefined && Option.isNone(model.relation(subject.type, subject.relation))) return yield* violation(`${subject.type} has no relation ${subject.relation}`);
      return subject;
    });

  return {
    check: (object, relation, subject, options) =>
      Effect.gen(function* () {
        const base = yield* call(options);
        const asking = yield* asked(object, relation);
        const who = yield* askedSubject(subject);
        return yield* check(evaluation(base)(who))(asking, relation);
      }),
    checkMany: (checks, options) =>
      Effect.gen(function* () {
        const base = yield* call(options);
        const evaluations = new Map<string, Evaluation>();
        return yield* Effect.forEach(
          checks,
          ({ object, relation, subject }) =>
            Effect.gen(function* () {
              const asking = yield* asked(object, relation);
              const who = yield* askedSubject(subject);
              const known = evaluations.get(subject);
              const evaluating = known ?? evaluation(base)(who);
              evaluations.set(subject, evaluating);
              return yield* check(evaluating)(asking, relation);
            }),
          { concurrency: base.limits.concurrency },
        );
      }),
    listObjects: (type, relation, subject, options) =>
      Effect.gen(function* () {
        const base = yield* call(options);
        if (Option.isNone(model.relation(type, relation))) return yield* violation(`${type} has no relation ${relation}`);
        const who = yield* askedSubject(subject);
        return yield* listObjects({ base, index })(who, type, relation);
      }),
    listSubjects: (object, relation, subjectType, options) =>
      Effect.gen(function* () {
        const base = yield* call(options);
        const asking = yield* asked(object, relation);
        if (!Array.contains(model.types, subjectType)) return yield* violation(`${subjectType} is no type of the model`);
        return yield* listSubjects(base)(asking, relation, subjectType);
      }),
    write: (changes, options) =>
      Effect.gen(function* () {
        const limits = { ...defaults, ...options?.limits };
        const added = yield* Effect.forEach(changes.adds ?? [], (input) => Effect.flatMap(parseTuple(input), (tuple) => allowedTuple(model, tuple)), { concurrency: 1 });
        const deleted = yield* Effect.forEach(changes.deletes ?? [], parseTuple, { concurrency: 1 });
        const adds = Array.dedupeWith(added, sameTuple);
        const deletes = Array.dedupeWith(deleted, sameTuple);
        if (adds.length + deletes.length > limits.maxWrites) return yield* LimitExceeded.make({ bound: "writes", max: limits.maxWrites });
        const clash = Array.findFirst(adds, (added) => Array.some(deletes, (deleted) => sameTuple(added, deleted)));
        if (Option.isSome(clash)) return yield* violation(`${text(clash.value).object}#${clash.value.relation}@${text(clash.value).subject} is both added and deleted`);
        const owned = yield* Effect.forEach(
          [...Array.map(adds, (tuple) => ({ tuple, add: true })), ...Array.map(deletes, (tuple) => ({ tuple, add: false }))],
          ({ tuple, add }) => Effect.map(store.shard(tuple.object), (shard) => ({ shard, adds: add ? [tuple] : [], deletes: add ? [] : [tuple] })),
          { concurrency: limits.concurrency },
        );
        const results = yield* Effect.forEach(byShard(owned), ({ shard, changes: grouped }) => shard.write(grouped), { concurrency: limits.concurrency });
        return { added: Array.reduce(results, 0, (sum, result) => sum + result.added), removed: Array.reduce(results, 0, (sum, result) => sum + result.removed) };
      }),
    read: (query) =>
      Effect.gen(function* () {
        const object = yield* Ref.object(query.object);
        const subject = query.subject === undefined ? undefined : yield* Ref.subject(query.subject);
        const after = query.after === undefined ? undefined : yield* cursor(object, query.after);
        if (query.relation !== undefined && !relationPattern.test(query.relation)) return yield* InvalidReferenceError.make({ reference: query.relation, reason: "expected a relation" });
        const shard = yield* store.shard(object);
        const limit = Math.min(query.limit ?? defaults.pageSize, defaults.maxResults);
        const page = yield* shard.read({
          object,
          limit,
          ...(query.relation === undefined ? {} : { relation: query.relation }),
          ...(subject === undefined ? {} : { subjects: [subject] }),
          ...(after === undefined ? {} : { after }),
        });
        const last = Array.last(page.tuples);
        return {
          tuples: Array.map(page.tuples, text),
          ...(page.next === undefined || Option.isNone(last) ? {} : { next: `${last.value.relation}@${Ref.formatSubject(last.value.subject)}` }),
        };
      }),
  };
};

const sameTuple = (left: Tuple, right: Tuple): boolean => text(left).object === text(right).object && left.relation === right.relation && text(left).subject === text(right).subject;

/** The tuple a cursor names: `relation@subject`, a relation having no `@`. */
const cursor = (object: Ref.ObjectRef, after: string): Effect.Effect<Tuple, InvalidReference> =>
  Option.match(String.indexOf("@")(after), {
    onNone: () => Effect.fail(InvalidReferenceError.make({ reference: after, reason: "expected a cursor as relation@subject" })),
    onSome: (at) => Effect.map(Ref.subject(String.slice(at + 1)(after)), (subject) => ({ object, relation: String.slice(0, at)(after), subject })),
  });

/** An engine over `model`, reading and writing the `TupleStore` and, to list objects, the `ReverseIndex` (an engine that never lists is given an empty one, `Memory.reverseIndex`). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a constructor, as `Model.make` is
export const make = <D extends Definition>(model: Model<D>, limits: Partial<Limits> = {}): Effect.Effect<Engine<D>, never, TupleStore | ReverseIndex> =>
  Effect.gen(function* () {
    const store = yield* TupleStore;
    const index = yield* ReverseIndex;
    const core = untyped(model, store, index, { ...defaultLimits, ...limits });
    return {
      model,
      untyped: core,
      check: (object, relation, subject, options) => core.check(object, relation, subject, options),
      ask: (object, relation, subject) => ({ object, relation, subject }),
      checkMany: (questions, options) => core.checkMany(questions, options),
      listObjects: (type, relation, subject, options) =>
        Effect.map(core.listObjects(type, relation, subject, options), Array.map((object): `${typeof type}:${string}` => `${type}:${object.id}`)),
      listSubjects: (object, relation, subjectType, options) =>
        Effect.map(core.listSubjects(object, relation, subjectType, options), Array.map((found): `${typeof subjectType}:${string}` => `${subjectType}:${found.id}`)),
      write: (changes, options) => core.write(changes, options),
      read: core.read,
    };
  });

/** A layer that provides the engine as `service`, a `Context.Service` the application declares for its model. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a constructor, as `Model.make` is
export const layer = <Id, D extends Definition>(service: Context.Key<Id, Engine<D>>, model: Model<D>, limits: Partial<Limits> = {}): Layer.Layer<Id, never, TupleStore | ReverseIndex> =>
  Layer.effect(service, make(model, limits));

