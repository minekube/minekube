/**
 * The model as typed TypeScript, no DSL. Each object type has relations, and a relation says who has it:
 *
 * - `direct("user", "group#member", "user:*")`: subjects a tuple may name: an object of a type, a userset (everyone
 *   who has `member` on a `group`) or everyone of a type. Only a `direct` relation takes tuples.
 * - `computed("admin")`: whoever has `admin` on the same object has it too ("admin implies member").
 * - `through("organization", "member")`: whoever has `member` on an object that the `organization` relation of this
 *   one names (a tuple to userset: "a network's members are its organization's members").
 * - `union`, `intersection`, `exclusion(base, subtract)` combine them.
 *
 * ```ts
 * const model = Model.make({
 *   user: {},
 *   group: { member: Model.direct("user", "group#member") },
 *   network: {
 *     admin: Model.direct("user"),
 *     member: Model.union(Model.computed("admin"), Model.direct("user", "group#member", "user:*")),
 *   },
 * });
 * ```
 *
 * A reference that names no type or relation of the model does not compile, and neither does a tuple or a check that
 * the model does not allow (`Engine`). The semantics follow Zanzibar and OpenFGA: a cycle among relations holds for
 * nobody by that path, a wildcard matches subjects of its type but not usersets, and resolution is bounded in depth.
 */
import { Array, Option, Order, Record, String } from "effect";
import { formatSubject, type SubjectRef } from "./Ref.ts";

export interface Direct<S extends readonly string[]> {
  readonly _tag: "Direct";
  readonly subjects: S;
}
export interface Computed<R extends string> {
  readonly _tag: "Computed";
  readonly relation: R;
}
export interface Through<V extends string, R extends string> {
  readonly _tag: "Through";
  readonly via: V;
  readonly relation: R;
}
export interface Union<Xs> {
  readonly _tag: "Union";
  readonly of: Xs;
}
export interface Intersection<Xs> {
  readonly _tag: "Intersection";
  readonly of: Xs;
}
export interface Exclusion<B, X> {
  readonly _tag: "Exclusion";
  readonly base: B;
  readonly subtract: X;
}

/** What a relation is: who has it, as a tree of the combinators. */
export type Rewrite =
  | Direct<readonly string[]>
  | Computed<string>
  | Through<string, string>
  | Union<readonly Rewrite[]>
  | Intersection<readonly Rewrite[]>
  | Exclusion<Rewrite, Rewrite>;

/** The subjects tuples may name: `user`, `group#member` or `user:*`. */
export const direct = <const S extends readonly string[]>(...subjects: S): Direct<S> => ({ _tag: "Direct", subjects });

/** Whoever has `relation` on the same object. */
export const computed = <const R extends string>(relation: R): Computed<R> => ({ _tag: "Computed", relation });

/** Whoever has `relation` on an object that this object's `via` relation names. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a node of the tree, it is no operation on a value
export const through = <const V extends string, const R extends string>(via: V, relation: R): Through<V, R> => ({ _tag: "Through", via, relation });

/** Whoever any of `of` gives it. */
export const union = <const Xs extends readonly Rewrite[]>(...of: Xs): Union<Xs> => ({ _tag: "Union", of });

/** Whoever all of `of` give it. */
export const intersection = <const Xs extends readonly Rewrite[]>(...of: Xs): Intersection<Xs> => ({ _tag: "Intersection", of });

/** Whoever `base` gives it and `subtract` does not. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- builds a node of the tree, it is no operation on a value
export const exclusion = <const B extends Rewrite, const X extends Rewrite>(base: B, subtract: X): Exclusion<B, X> => ({ _tag: "Exclusion", base, subtract });

/** Types, each with its relations. */
export type Definition = Readonly<Record<string, Readonly<Record<string, Rewrite>>>>;

// Types: the references of a definition, checked as it is made, and the text forms a tuple or a check may take.

/** The subjects a rewrite's `direct` lists name, anywhere in it. */
export type DirectRefs<N> = N extends Direct<infer S>
  ? S[number]
  : N extends Union<readonly (infer E)[]>
    ? DirectRefs<E>
    : N extends Intersection<readonly (infer E)[]>
      ? DirectRefs<E>
      : N extends Exclusion<infer B, infer X>
        ? DirectRefs<B> | DirectRefs<X>
        : never;

type Types<D> = keyof D & string;
type RelationsOf<D, T> = T extends keyof D ? keyof D[T] & string : never;

/** Every subject a definition may name: `user`, `user:*`, `group#member`. */
type KnownRefs<D> = Types<D> | `${Types<D>}:*` | { [T in Types<D>]: `${T}#${keyof D[T] & string}` }[Types<D>];

type ThroughProblems<D, T extends string, V extends string, R extends string> = V extends RelationsOf<D, T>
  ? [Exclude<DirectRefs<D[T & keyof D][V & keyof D[T & keyof D]]>, Types<D>>] extends [never]
    ? [DirectRefs<D[T & keyof D][V & keyof D[T & keyof D]]>] extends [never]
      ? `${T}: through("${V}", "${R}"): ${V} takes no tuples`
      : R extends RelationsOf<D, DirectRefs<D[T & keyof D][V & keyof D[T & keyof D]]>>
        ? never
        : `${T}: through("${V}", "${R}"): no type that ${V} names has ${R}`
    : `${T}: through("${V}", "${R}"): ${V} must name types alone, not usersets or wildcards`
  : `${T}: through("${V}", "${R}"): ${V} is no relation of ${T}`;

type NodeProblems<D, T extends string, N> = N extends Direct<infer S>
  ? [Exclude<S[number], KnownRefs<D>>] extends [never]
    ? never
    : `${T}: direct names ${Exclude<S[number], KnownRefs<D>>}, which is no type or relation of the model`
  : N extends Computed<infer R>
    ? R extends RelationsOf<D, T>
      ? never
      : `${T}: computed("${R}"): ${R} is no relation of ${T}`
    : N extends Through<infer V, infer R>
      ? ThroughProblems<D, T, V, R>
      : N extends Union<readonly (infer E)[]>
        ? NodeProblems<D, T, E>
        : N extends Intersection<readonly (infer E)[]>
          ? NodeProblems<D, T, E>
          : N extends Exclusion<infer B, infer X>
            ? NodeProblems<D, T, B> | NodeProblems<D, T, X>
            : never;

type Problems<D> = { [T in Types<D>]: { [R in keyof D[T] & string]: NodeProblems<D, T, D[T][R]> }[keyof D[T] & string] }[Types<D>];

/** What `make` takes besides the definition: nothing, or the problems it has, which fail to compile. */
export type Valid<D> = [Problems<D>] extends [never] ? unknown : { readonly "the model has problems": Problems<D> };

/** The types of a definition. */
export type Type<D> = Types<D>;

/** The relations of one type. */
export type Relation<D, T> = RelationsOf<D, T>;

/** An object of the model as text: `network:play`. */
export type ObjectText<D> = { [T in Types<D>]: `${T}:${string}` }[Types<D>];

/** The type of an object's text: `network` for `network:play`. */
export type TypeOf<D, O extends string> = O extends `${infer T}:${string}` ? (T extends Types<D> ? T : never) : never;

/** The text subjects a ref stands for: `user` is `user:${string}`, `group#member` is `group:${string}#member`, `user:*` itself. */
export type Pattern<Ref extends string> = Ref extends `${infer T}#${infer R}`
  ? `${T}:${string}#${R}`
  : Ref extends `${infer T}:*`
    ? `${T}:*`
    : `${Ref}:${string}`;

type RewriteOf<D, T, R> = T extends keyof D ? (R extends keyof D[T] ? D[T][R] : never) : never;

/** What a tuple may name as subject of `relation` on `type`: the subjects of its `direct`; none if it takes no tuples. */
export type Writable<D, T, R> = Pattern<DirectRefs<RewriteOf<D, T, R>>>;

type Reach<D, T, R, Seen> = `${T & string}#${R & string}` extends Seen
  ? never
  : ReachNode<D, T, RewriteOf<D, T, R>, Seen | `${T & string}#${R & string}`>;

type ReachNode<D, T, N, Seen> = N extends Direct<infer S>
  ? S[number] | ReachRef<D, S[number], Seen>
  : N extends Computed<infer R>
    ? Reach<D, T, R, Seen>
    : N extends Through<infer V, infer R>
      ? ReachParent<D, DirectRefs<RewriteOf<D, T, V>>, R, Seen>
      : N extends Union<readonly (infer E)[]>
        ? ReachNode<D, T, E, Seen>
        : N extends Intersection<readonly (infer E)[]>
          ? ReachNode<D, T, E, Seen>
          : N extends Exclusion<infer B, infer _X>
            ? ReachNode<D, T, B, Seen>
            : never;

type ReachRef<D, Ref, Seen> = Ref extends `${infer T}#${infer R}` ? Reach<D, T, R, Seen> : Ref extends `${infer T}:*` ? T : never;

type ReachParent<D, Parent, R, Seen> = Parent extends keyof D ? (R extends keyof D[Parent] ? Reach<D, Parent, R, Seen> : never) : never;

/** Whom a check of `relation` on `type` may name: the subjects that can have it, through every relation it is made of. */
export type Askable<D, T, R> = Pattern<Reach<D, T, R, never> & string>;

/** The types a subject of `relation` on `type` may be, to list: `user` for the subjects that can have it directly or through usersets. */
export type SubjectType<D, T, R> = Extract<Reach<D, T, R, never>, Types<D>> & string;

// Runtime: the definition, compiled for the engine.

/** A subject in a `direct` list, parsed. */
export interface DirectRef {
  readonly type: string;
  /** A userset: `group#member`. */
  readonly relation?: string;
  /** `user:*`. */
  readonly wildcard: boolean;
}

/** A relation as the engine uses it. */
export interface Compiled {
  readonly rewrite: Rewrite;
  readonly direct: ReadonlyArray<DirectRef>;
  /** Whether a tuple of this relation may name a userset. */
  readonly usersets: boolean;
}

/** A relation that is made of another, for the reverse expansion `listObjects` does. */
export interface Dependent {
  readonly type: string;
  readonly relation: string;
  /** For `through`: the relation of `type` that names the parent. */
  readonly via?: string;
}

export interface Model<D extends Definition = Definition> {
  readonly definition: D;
  readonly types: ReadonlyArray<string>;
  /** The relation as the engine uses it, or none if the model has no such type or relation. */
  readonly relation: (type: string, relation: string) => Option.Option<Compiled>;
  /** The relations of the same type that include `computed(relation)`. */
  readonly computedBy: (type: string, relation: string) => ReadonlyArray<Dependent>;
  /** The relations of other types that reach `relation` on `type` through a `through`. */
  readonly throughBy: (type: string, relation: string) => ReadonlyArray<Dependent>;
  /** The relations of one object whose tuples resolving `relation` on it can read (its own `direct` ones, those it is `computed` from, and the `through` relations that name parents): one read of them serves the object for the whole call. */
  readonly readsOf: (type: string, relation: string) => ReadonlyArray<string>;
  /** Why a tuple of `relation` on `type` may not name `subject`; none if it may. */
  readonly refusal: (type: string, relation: string, subject: SubjectRef) => Option.Option<string>;
}

const key = (type: string, relation: string): string => `${type}#${relation}`;

const parseDirect = (ref: string): DirectRef =>
  Option.match(String.indexOf("#")(ref), {
    onSome: (hash) => ({ type: String.slice(0, hash)(ref), relation: String.slice(hash + 1)(ref), wildcard: false }),
    onNone: () => (String.endsWith(":*")(ref) ? { type: String.slice(0, -2)(ref), wildcard: true } : { type: ref, wildcard: false }),
  });

const directOf = (node: Rewrite): ReadonlyArray<string> => {
  switch (node._tag) {
    case "Direct":
      return node.subjects;
    case "Union":
    case "Intersection":
      return Array.flatMap(node.of, directOf);
    case "Exclusion":
      return [...directOf(node.base), ...directOf(node.subtract)];
    default:
      return [];
  }
};

/** The relations a rewrite is made of, without the combinators. */
export const leaves = (node: Rewrite): ReadonlyArray<Rewrite> => {
  switch (node._tag) {
    case "Union":
    case "Intersection":
      return Array.flatMap(node.of, leaves);
    case "Exclusion":
      return [...leaves(node.base), ...leaves(node.subtract)];
    default:
      return [node];
  }
};

const describe = (ref: DirectRef): string => (ref.relation === undefined ? (ref.wildcard ? `${ref.type}:*` : ref.type) : `${ref.type}#${ref.relation}`);

const accepts = (direct: ReadonlyArray<DirectRef>, subject: SubjectRef): boolean =>
  Array.some(direct, (ref) => ref.type === subject.type && (subject.id === "*" ? ref.wildcard : !ref.wildcard && ref.relation === subject.relation));

/** A model from its definition. A relation that names no type or relation of it does not compile. */
export const make = <const D extends Definition>(definition: D & Valid<D>): Model<D> => {
  const widened: Definition = definition;
  const entries = Array.flatMap(Record.toEntries(widened), ([type, own]) => Array.map(Record.toEntries(own), ([relation, rewrite]) => ({ type, relation, rewrite })));
  const compiled = new Map<string, Compiled>(
    Array.map(entries, ({ type, relation, rewrite }) => {
      const direct = Array.map(directOf(rewrite), parseDirect);
      return [key(type, relation), { rewrite, direct, usersets: Array.some(direct, (ref) => ref.relation !== undefined) }];
    }),
  );
  const computed = new Map<string, Array<Dependent>>();
  const through = new Map<string, Array<Dependent>>();
  const add = (into: Map<string, Array<Dependent>>, at: string, dependent: Dependent) => {
    into.set(at, [...(into.get(at) ?? []), dependent]);
  };
  for (const { type, relation, rewrite } of entries) {
    for (const leaf of leaves(rewrite)) {
      if (leaf._tag === "Computed") add(computed, key(type, leaf.relation), { type, relation });
      if (leaf._tag === "Through") {
        const parents = Array.filter(compiled.get(key(type, leaf.via))?.direct ?? [], (ref) => ref.relation === undefined && !ref.wildcard);
        for (const parent of parents) {
          if (compiled.has(key(parent.type, leaf.relation))) add(through, key(parent.type, leaf.relation), { type, relation, via: leaf.via });
        }
      }
    }
  }
  const types = Record.keys(widened);
  const reads = new Map<string, ReadonlyArray<string>>();
  const collect = (type: string, name: string, walked: Set<string>, needed: Set<string>): void => {
    const own = compiled.get(key(type, name));
    if (own === undefined || walked.has(name)) return;
    walked.add(name);
    for (const leaf of leaves(own.rewrite)) {
      if (leaf._tag === "Direct") needed.add(name);
      if (leaf._tag === "Computed") collect(type, leaf.relation, walked, needed);
      if (leaf._tag === "Through") needed.add(leaf.via);
    }
  };
  const readsOf = (type: string, name: string): ReadonlyArray<string> => {
    const known = reads.get(key(type, name));
    if (known !== undefined) return known;
    const needed = new Set<string>();
    collect(type, name, new Set<string>(), needed);
    const sorted = Array.sort([...needed], Order.String);
    reads.set(key(type, name), sorted);
    return sorted;
  };
  const relation = (type: string, name: string) => Option.fromNullishOr(compiled.get(key(type, name)));
  return {
    definition,
    types,
    relation,
    readsOf,
    computedBy: (type, name) => computed.get(key(type, name)) ?? [],
    throughBy: (type, name) => through.get(key(type, name)) ?? [],
    refusal: (type, name, subject) => {
      if (!Array.contains(types, type)) return Option.some(`${type} is no type of the model`);
      return Option.match(relation(type, name), {
        onNone: () => Option.some(`${type} has no relation ${name}`),
        onSome: ({ direct }) => {
          if (direct.length === 0) return Option.some(`${type}#${name} takes no tuples: it is made of other relations`);
          if (accepts(direct, subject)) return Option.none();
          return Option.some(`${type}#${name} does not take ${formatSubject(subject)}: it takes ${Array.join(Array.map(direct, describe), ", ")}`);
        },
      });
    },
  };
};
