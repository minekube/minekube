import { describe, expect, it } from "bun:test";
import type { Assignment, Bundle, Revision } from "@minekube/network/Registry";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import * as Revisions from "../src/Revisions.ts";

const run = <A, E>(effect: Effect.Effect<A, E, Digest.Digest>) => Effect.runPromise(effect.pipe(Effect.provide(Digest.layerWebCrypto)));

const digestOf = (text: string) => run(Revisions.digest(new TextEncoder().encode(text)));
const bundle = async (name: string, platform: Bundle["platform"], source: string): Promise<Bundle> => ({ name, platform, digest: await digestOf(source) });
const revision = async (bundles: ReadonlyArray<Bundle>): Promise<Revision> => ({ id: await run(Revisions.id(bundles)), bundles, createdAt: 0, by: "Alex" });

describe("revisions", () => {
  it("are the same for the same bundles, in any order", async () => {
    const a = await bundle("bedwars", "paper", "a");
    const b = await bundle("lobby", "velocity", "b");
    expect(await run(Revisions.id([a, b]))).toBe(await run(Revisions.id([b, a])));
    expect(await run(Revisions.id([a]))).not.toBe(await run(Revisions.id([a, b])));
  });

  it("give each instance its platform's bundles of every selector that picks it, the later assignment winning", async () => {
    const all = await revision([await bundle("bedwars", "paper", "1"), await bundle("lobby", "velocity", "1")]);
    const canary = await revision([await bundle("bedwars", "paper", "2")]);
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
  });

  it("give nothing for a selector that picks no instance or a revision that is gone", async () => {
    const all = await revision([await bundle("bedwars", "paper", "1")]);
    expect(Revisions.desired([{ selector: "game=skywars", revision: all.id, at: 1, by: "Alex" }], new Map([[all.id, all]]), { game: "bedwars" }, "paper")).toEqual([]);
    expect(Revisions.desired([{ selector: "", revision: all.id, at: 1, by: "Alex" }], new Map(), {}, "paper")).toEqual([]);
  });
});
