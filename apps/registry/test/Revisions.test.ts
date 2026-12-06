import { describe, expect, it } from "bun:test";
import type { Assignment, Bundle, Revision } from "@minekube/network/Registry";
import { Effect, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import * as Revisions from "../src/Revisions.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Digest.Digest>) => Effect.runPromise(effect.pipe(Effect.provide(Digest.layerWebCrypto)));

const bundle = (name: string, platform: Bundle["platform"], source: string) =>
  Revisions.digest(new TextEncoder().encode(source)).pipe(Effect.map((digest): Bundle => ({ name, platform, digest })));
const revision = (bundles: ReadonlyArray<Bundle>) =>
  Revisions.id(bundles).pipe(Effect.map((id): Revision => ({ id, bundles, createdAt: 0, by: "Alex" })));

describe("revisions", () => {
  it("are the same for the same bundles, in any order", () =>
    run(Effect.gen(function* () {
      const a = yield* bundle("bedwars", "paper", "a");
      const b = yield* bundle("lobby", "velocity", "b");
      const ab = yield* Revisions.id([a, b]);
      const ba = yield* Revisions.id([b, a]);
      const onlyA = yield* Revisions.id([a]);
      expect(ab).toBe(ba);
      expect(onlyA).not.toBe(ab);
    })));

  it("keep their ids without a platform version, and tell the same bundles built for two versions apart", () =>
    run(Effect.gen(function* () {
      const a = yield* bundle("bedwars", "paper", "a");
      const before = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))))([["paper", "bedwars", a.digest]]);
      const digest = yield* Revisions.digest(new TextEncoder().encode(before));
      const id = yield* Revisions.id([a]);
      expect(id).toBe(digest);
      const forOld = yield* Revisions.id([{ ...a, version: "1.21.8" }]);
      const forNew = yield* Revisions.id([{ ...a, version: "26.3" }]);
      expect(forOld).not.toBe(forNew);
      expect(forOld).not.toBe(digest);
    })));

  it("give each instance its platform's bundles of every selector that picks it, the later assignment winning", () =>
    run(Effect.gen(function* () {
      const all = yield* revision([yield* bundle("bedwars", "paper", "1"), yield* bundle("lobby", "velocity", "1")]);
      const canary = yield* revision([yield* bundle("bedwars", "paper", "2")]);
      const revisions = new Map([[all.id, all], [canary.id, canary]]);
      const assignments: Array<Assignment> = [
        { selector: "", revision: all.id, at: 1, by: "Alex" },
        { selector: "channel=canary", revision: canary.id, at: 2, by: "Alex" },
      ];
      expect(Revisions.desired(assignments, revisions, {}, "paper")).toEqual([all.bundles[0]!]);
      expect(Revisions.desired(assignments, revisions, { channel: "canary" }, "paper")).toEqual([canary.bundles[0]!]);
      expect(Revisions.desired(assignments, revisions, { channel: "canary" }, "velocity")).toEqual([all.bundles[1]!]);
      // Assigned to everyone again later: the canary runs it too.
      expect(Revisions.desired([...assignments, { selector: "", revision: all.id, at: 3, by: "Alex" }], revisions, { channel: "canary" }, "paper"))
        .toEqual([all.bundles[0]!]);
    })));

  it("give nothing for a selector that picks no instance or a revision that is gone", () =>
    run(Effect.gen(function* () {
      const all = yield* revision([yield* bundle("bedwars", "paper", "1")]);
      expect(Revisions.desired([{ selector: "game=skywars", revision: all.id, at: 1, by: "Alex" }], new Map([[all.id, all]]), { game: "bedwars" }, "paper")).toEqual([]);
      expect(Revisions.desired([{ selector: "", revision: all.id, at: 1, by: "Alex" }], new Map(), {}, "paper")).toEqual([]);
    })));
});

describe("assignments", () => {
  it("remember the revision their selector ran before, for a rollback", () => {
    const [a, b] = [String.repeat("a", 64), String.repeat("b", 64)];
    const first = Revisions.assign(undefined, { selector: "", revision: a, at: 1, by: "Alex" });
    expect(first.previous).toBeUndefined();
    const second = Revisions.assign(first, { selector: "", revision: b, at: 2, by: "Alex" });
    expect(second.previous).toBe(a);
    // The same revision again keeps what it remembered; a rollback remembers the one it replaced.
    expect(Revisions.assign(second, { selector: "", revision: b, at: 3, by: "Alex" }).previous).toBe(a);
    expect(Revisions.assign(second, { selector: "", revision: a, at: 4, by: "Alex" }).previous).toBe(b);
  });
});

describe("lookups", () => {
  it("name the one revision whose id starts with the reference, and refuse more than one", () =>
    run(Effect.gen(function* () {
      const one = yield* revision([yield* bundle("lobby", "velocity", "1")]);
      const two = yield* revision([yield* bundle("lobby", "velocity", "2")]);
      expect(Revisions.lookup([])).toEqual({ _tag: "Missing" });
      expect(Revisions.lookup([one])).toEqual({ _tag: "Found", revision: one });
      expect(Revisions.lookup([one, two])).toEqual({ _tag: "Ambiguous", ids: [one.id, two.id] });
    })));
});
