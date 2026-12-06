import { describe, expect, it } from "bun:test";
import { Array, Effect, Record, String } from "effect";
import * as Migrate from "../src/Migrate.ts";

/** An object's storage in memory, listed in key order as a Durable Object's is. */
const memory = (entries: Record.ReadonlyRecord<string, unknown>) => {
  const values = new Map<string, unknown>(Record.toEntries(entries));
  const store: Migrate.Store<never> = {
    get: (key) => Effect.sync(() => values.get(key)),
    put: (key, value) => Effect.sync(() => void values.set(key, value)),
    list: ({ prefix, limit, startAfter }) =>
      Effect.sync(() => {
        const keys = Array.sort(Array.filter([...values.keys()], (key) => String.startsWith(key, prefix) && (startAfter === undefined || key > startAfter)), String.Order);
        return new Map(Array.map(Array.take(keys, limit), (key) => [key, values.get(key)] as const));
      }),
    delete: (keys) => Effect.sync(() => Array.forEach(keys, (key) => values.delete(key))),
  };
  return { store, keys: () => Array.sort([...values.keys()], String.Order), values };
};

describe("the one-off migration to admissions by epoch", () => {
  it("forgets the directory's old pointers and every invite used before it, once", () =>
    Effect.runPromise(Effect.gen(function* () {
      const used = Array.map(Array.range(1, 300), (n) => [`invite:used${n}`, { network: "alpha", expiresAt: 1, usedBy: "abc" }] as const);
      const directory = memory({
        ...Record.fromEntries(used),
        "invite:unused": { network: "alpha", expiresAt: 1 },
        "networkInvite:alpha:unused": 1,
        "key:abc": "alpha",
        "key:def": "beta",
        "relay:r1": { id: "r1" },
      });
      yield* Migrate.directory(directory.store);
      expect(directory.keys()).toEqual(["invite:unused", "networkInvite:alpha:unused", "relay:r1", "storage"]);
      // Once: an invite used after it stays, as it may be shown again until its network admitted the key.
      directory.values.set("invite:new", { network: "alpha", expiresAt: 1, usedBy: "abc" });
      yield* Migrate.directory(directory.store);
      expect(directory.values.has("invite:new")).toBe(true);
    })));

  it("forgets a network's old members, and keeps a network that had any from being taken", () =>
    Effect.runPromise(Effect.gen(function* () {
      const network = memory({ "member:abc": { labels: {} }, "instance:abc": { id: "abc" }, "trust:x y": {}, name: "alpha" });
      yield* Migrate.network(network.store);
      expect(network.keys()).toEqual(["name", "storage", "trust:x y", "used"]);
      const empty = memory({});
      yield* Migrate.network(empty.store);
      expect(empty.keys()).toEqual(["storage"]);
    })));
});
