import * as LabelSelector from "@minekube/network/LabelSelector";
import type { Assignment, Bundle, Revision } from "@minekube/network/Registry";
import { Effect, Option, Schema } from "effect";
import { Digest } from "effect/crypto";

// Revisions (docs/network.md, "Revision: alles, was ausgerollt wird"): the rules, apart from the Durable Object
// that stores them, so they are tested in Bun.

/** The SHA-256 of `bytes`, hex: a bundle's address. */
export const digest = (bytes: Uint8Array) => Effect.flatMap(Digest.Digest, (digests) => digests.digestHex(Digest.sha256, bytes));

/** A revision's id: the digest of its bundles, in a fixed order, so the same bundles are the same revision. */
export const id = (bundles: ReadonlyArray<Bundle>) =>
  digest(new TextEncoder().encode(JSON.stringify(sorted(bundles).map(({ name, platform, digest }) => [platform, name, digest]))));

/** Bundles by platform, then name. */
export const sorted = (bundles: ReadonlyArray<Bundle>) =>
  [...bundles].sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));

/**
 * The bundles an instance with `labels` on `platform` runs: those of every revision whose selector picks it. Where
 * two revisions have a bundle of the same name, the one assigned later wins.
 */
export const desired = (
  assignments: ReadonlyArray<Assignment>,
  revisions: ReadonlyMap<string, Revision>,
  labels: Readonly<Record<string, string>>,
  platform: string,
) => {
  const bundles = new Map<string, Bundle>();
  for (const assignment of [...assignments].sort((a, b) => a.at - b.at)) {
    const selector = Schema.decodeOption(LabelSelector.FromString)(assignment.selector);
    if (Option.isNone(selector) || !LabelSelector.matches(selector.value)(labels)) continue;
    for (const bundle of revisions.get(assignment.revision)?.bundles ?? []) {
      if (bundle.platform === platform) bundles.set(bundle.name, bundle);
    }
  }
  return sorted([...bundles.values()]);
};
