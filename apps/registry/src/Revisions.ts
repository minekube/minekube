import * as LabelSelector from "@minekube/network/LabelSelector";
import type { Assignment, Bundle, Revision } from "@minekube/network/Registry";
import { Array, Effect, Option, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { dual } from "effect/Function";

/**
 * What a revision's id digests: its bundles as `[platform, name, digest]`, as JSON, with the platform version they
 * were built for after the digest where they name one. Bundles without a version keep the ids they had before.
 */
const Fingerprint = Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String)));

// Revisions (docs/network.md, "Revision: alles, was ausgerollt wird"): the rules, apart from the Durable Object
// that stores them, so they are tested in Bun.

/** The SHA-256 of `bytes`, hex: a bundle's address. */
export const digest = (bytes: Uint8Array) => Effect.flatMap(Digest.Digest, (digests) => digests.digestHex(Digest.sha256, bytes));

/** A revision's id: the digest of its bundles, in a fixed order, so the same bundles are the same revision. */
export const id = (bundles: ReadonlyArray<Bundle>) =>
  Schema.encodeEffect(Fingerprint)(Array.map(sorted(bundles), ({ name, platform, digest, version }) => (version === undefined ? [platform, name, digest] : [platform, name, digest, version]))).pipe(
    // Strings always encode.
    Effect.orDie,
    Effect.flatMap((text) => digest(new TextEncoder().encode(text))),
  );

/** Bundles by platform, then name. */
export const sorted = (bundles: ReadonlyArray<Bundle>) =>
  [...bundles].sort((a, b) => String.localeCompare(a.platform, b.platform) || String.localeCompare(a.name, b.name));

/**
 * The bundles an instance with `labels` on `platform` runs: those of every revision whose selector picks it. Where
 * two revisions have a bundle of the same name, the one assigned later wins.
 */
export const desired: {
  (revisions: ReadonlyMap<string, Revision>, labels: LabelSelector.Labels, platform: string): (assignments: ReadonlyArray<Assignment>) => Bundle[];
  (assignments: ReadonlyArray<Assignment>, revisions: ReadonlyMap<string, Revision>, labels: LabelSelector.Labels, platform: string): Bundle[];
} = dual(4, (
  assignments: ReadonlyArray<Assignment>,
  revisions: ReadonlyMap<string, Revision>,
  labels: LabelSelector.Labels,
  platform: string,
): Bundle[] => {
  const bundles = new Map<string, Bundle>();
  for (const assignment of [...assignments].sort((a, b) => a.at - b.at)) {
    const selector = Schema.decodeOption(LabelSelector.FromString)(assignment.selector);
    if (Option.isNone(selector) || !LabelSelector.matches(selector.value)(labels)) continue;
    for (const bundle of revisions.get(assignment.revision)?.bundles ?? []) {
      if (bundle.platform === platform) bundles.set(bundle.name, bundle);
    }
  }
  return sorted([...bundles.values()]);
});

/**
 * The assignment of `revision` to `selector` that replaces `before`: it remembers the revision the selector ran before,
 * for `mk rollback`, and keeps what it remembered when the same revision is assigned again.
 */
export const assign: {
  (assignment: Omit<Assignment, "previous">): (before: Assignment | undefined) => Assignment;
  (before: Assignment | undefined, assignment: Omit<Assignment, "previous">): Assignment;
} = dual(2, (before: Assignment | undefined, assignment: Omit<Assignment, "previous">): Assignment => {
  const previous = before === undefined ? undefined : before.revision === assignment.revision ? before.previous : before.revision;
  return previous === undefined ? assignment : { ...assignment, previous };
});

/** The revision a reference names, by its id or the id's start: found, none, or more than one. */
export type Lookup =
  | { readonly _tag: "Found"; readonly revision: Revision }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Ambiguous"; readonly ids: ReadonlyArray<string> };

/** What the revisions whose ids start with a reference make of it: two are enough to know it names no single one. */
export const lookup = (matching: ReadonlyArray<Revision>): Lookup => {
  const [only, ...others] = matching;
  if (only === undefined) return { _tag: "Missing" };
  if (others.length > 0) return { _tag: "Ambiguous", ids: Array.map(matching, ({ id }) => id) };
  return { _tag: "Found", revision: only };
};

/** What a rollback assigns: a revision, or why there is none. */
export type Rollback = Lookup | { readonly _tag: "Unassigned" } | { readonly _tag: "NoPrevious"; readonly running: string };
