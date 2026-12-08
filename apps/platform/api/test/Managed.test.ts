import { Change as ChangeSchema, conditionsOf, instanceCeiling } from "@minekube/network/Instances";
import type { Capabilities, Change, EnsureRequest, FailReason, Grant, Observed, Spec } from "@minekube/network/Instances";
import type { Instance } from "@minekube/network/Registry";
import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema, String } from "effect";
import { SecureRandom } from "effect/crypto";
import * as Instances from "../src/Instances.ts";
import * as Managed from "../src/Managed.ts";
import * as Membership from "../src/Membership.ts";

const host = "system:serviceaccount:cloud-games-system:cloud-games-host";
const grant: Grant = { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 10_240 };
const capabilities: Capabilities = { _tag: "Capabilities", versions: { paper: ["26.3"], minestom: ["2026.10.07-26.2"] }, classes: ["standard"], memorySnapshot: false };
const hosting: Managed.Hosting = { host, grant, capabilities };
const nothing = Managed.usage([], [], undefined);
const at = (now: number, version = now): Managed.At => ({ now, version });
const conditions = (now: number, usage: Managed.Usage = nothing): Managed.Conditions => ({ ...at(now), hosting, why: "", usage });
/** No host granted, or one that has not said what it serves. */
const unhosted = (now: number, granted?: Managed.Hosting): Managed.Conditions => ({ ...at(now), hosting: granted, why: "No host runs instances for this network", usage: nothing });

const spec: Spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } };
const withWorld: Spec = { ...spec, volumes: { "/data": { name: "world", sizeMiB: 5120 } } };
const kind: Spec = { ...spec, input: { map: "castle", mode: "solo" } };

const key = (letter: string) => String.repeat(letter, 64);

const member = (overrides: Partial<Instance> = {}): Instance => ({
  id: key("a"),
  labels: {},
  online: true,
  load: { ready: true, players: 0, maxPlayers: 20 },
  addrs: [],
  ...overrides,
});

/** A slot as `ensure` creates it at `now`. */
const created = (name: string, request: EnsureRequest, now = 1_000, usage = nothing): Managed.Slot => {
  const ensured = Managed.ensure(undefined, name, request, conditions(now, usage));
  if (ensured._tag !== "Created") throw new Error(`${name} was not created: ${ensured._tag}`);
  return ensured.slot;
};

/** `slot` with a key bound by `epoch`. */
const bound = (slot: Managed.Slot, id = key("a"), epoch = 1) => Managed.bind(slot, id, epoch, at(slot.since));

const observed = (slot: Managed.Slot, state: Observed["state"], reason?: Observed["reason"]): Managed.Slot => ({
  ...slot,
  observed: { name: slot.name, generation: slot.generation, state, ...(reason === undefined ? {} : { reason }) },
});

describe("ensure", () => {
  test("creates a running instance at the first generation, on the network's host", () => {
    const slot = created("main", { spec }, 1_000);
    expect(slot).toEqual({ name: "main", generation: 1, resourceVersion: 1_000, revision: 1_000, spec, labels: {}, desired: "Running", priority: 0, createdAt: 1_000, wake: "onRoute", host, since: 1_000 });
  });

  test("creates a stopped one with initially, and takes labels and wake", () => {
    const slot = created("main", { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped", wake: "manual" });
    expect([slot.desired, slot.labels, slot.wake]).toEqual(["Stopped", { "minekube.com/entry": "true" }, "manual"]);
  });

  test("answers an instance with the same spec as it is, whatever else the request says", () => {
    const slot = created("round", { spec: kind });
    const again = Managed.ensure(slot, "round", { spec: { ...kind, input: { mode: "solo", map: "castle" } }, initially: "Stopped", labels: { other: "x" } }, conditions(2_000));
    expect(again).toEqual({ _tag: "Unchanged", slot });
  });

  test("refuses another spec, or an instance being deleted, with the instance as it is", () => {
    const slot = created("round", { spec: kind });
    const other = Managed.ensure(slot, "round", { spec: { ...kind, input: { map: "desert", mode: "solo" } } }, conditions(2_000));
    expect(other._tag === "Conflict" ? other.current : undefined).toEqual(slot);
    const removed = Managed.remove(slot, undefined, at(2_000));
    if (removed._tag !== "Removed") throw new Error(removed._tag);
    const deleting = Managed.ensure(removed.slot, "round", { spec: kind }, conditions(3_000));
    expect(deleting._tag).toBe("Conflict");
  });

  test("continues the generations of a deleted instance", () => {
    const tombstone: Managed.Tombstone = { name: "round", gone: true, generation: 4, resourceVersion: 30 };
    const ensured = Managed.ensure(tombstone, "round", { spec }, conditions(5_000));
    expect(ensured._tag === "Created" ? ensured.slot.generation : 0).toBe(5);
  });

  test("refuses what no host of the network serves", () => {
    // No host at all: its own refusal, not a full grant.
    expect(Managed.ensure(undefined, "main", { spec }, unhosted(1_000))._tag).toBe("NoHost");
    expect(Managed.ensure(undefined, "main", { spec: { ...spec, version: "1.21.8" } }, conditions(1_000))._tag).toBe("Unsupported");
    expect(Managed.ensure(undefined, "main", { spec: { ...spec, platform: "minestom" } }, conditions(1_000))._tag).toBe("Unsupported");
    expect(Managed.ensure(undefined, "main", { spec: { ...spec, class: "large" } }, conditions(1_000))._tag).toBe("Unsupported");
    expect(Managed.ensure(undefined, "main", { spec: { ...spec, class: "standard" } }, conditions(1_000))._tag).toBe("Created");
    // A host that has not said what it serves yet fails it later, as Unsupported from the host.
    expect(Managed.ensure(undefined, "main", { spec: { ...spec, version: "1.21.8" } }, unhosted(1_000, { host, grant }))._tag).toBe("Created");
  });

  test("an instance asks to run always whatever the grant allows: it keeps the wake it asked for", () => {
    const hub = Managed.ensure(undefined, "hub", { spec, wake: "always" }, conditions(1_000));
    expect(hub._tag === "Created" ? hub.slot.wake : undefined).toBe("always");
    // Without a host the refusal is NoHost, as for any instance.
    expect(Managed.ensure(undefined, "hub", { spec, wake: "always" }, unhosted(1_000))._tag).toBe("NoHost");
    // And a created one changes to it: what it gets is the grant's (effectiveWake), not a refusal.
    const slot = created("main", { spec });
    const changed = Managed.set(slot, { wake: "always" }, undefined, conditions(2_000));
    expect(changed._tag === "Set" ? changed.slot.wake : undefined).toBe("always");
  });

  test("keeps within the grant: running instances, memory and volumes", () => {
    const one = created("one", { spec });
    const two = created("two", { spec: { ...spec, resources: { memoryMiB: 2048 } } });
    const both = Managed.usage([one, two], [], undefined);
    expect(Managed.ensure(undefined, "three", { spec }, conditions(1_000, both))._tag).toBe("OverQuota");
    // A stopped one takes nothing but its volumes.
    expect(Managed.ensure(undefined, "three", { spec, initially: "Stopped" }, conditions(1_000, both))._tag).toBe("Created");
    const memory = Managed.usage([two], [], undefined);
    expect(Managed.ensure(undefined, "big", { spec: { ...spec, resources: { memoryMiB: 2049 } } }, conditions(1_000, memory))._tag).toBe("OverQuota");
    expect(Managed.ensure(undefined, "big", { spec: { ...spec, resources: { memoryMiB: 2048 } } }, conditions(1_000, memory))._tag).toBe("Created");
    const volumes = Managed.usage([], [["old", { host, sizeMiB: 6_000, keyBound: true }]], undefined);
    expect(Managed.ensure(undefined, "main", { spec: withWorld, initially: "Stopped" }, conditions(1_000, volumes))._tag).toBe("OverQuota");
    const ensured = Managed.ensure(undefined, "main", { spec: withWorld, initially: "Stopped" }, conditions(1_000));
    expect(ensured._tag === "Created" ? ensured.volumes : []).toEqual([["world", { host, sizeMiB: 5120, keyBound: false }]]);
  });

  test("keeps the instances of a network, running or not, within the grant's count and the ceiling", () => {
    const three = Managed.usage(Array.map(["a", "b", "c"], (name) => created(name, { spec, initially: "Stopped" })), [], undefined);
    const few: Managed.Conditions = { ...conditions(1_000, three), hosting: { ...hosting, grant: { ...grant, maxInstances: 3 } } };
    expect(Managed.ensure(undefined, "d", { spec, initially: "Stopped" }, few)._tag).toBe("OverQuota");
    // One being deleted still counts, until its host saw it gone.
    const removed = Managed.remove(created("c", { spec, initially: "Stopped" }), undefined, at(2_000));
    if (removed._tag !== "Removed") throw new Error(removed._tag);
    const deleting = Managed.usage([created("a", { spec, initially: "Stopped" }), created("b", { spec, initially: "Stopped" }), removed.slot], [], undefined);
    expect(Managed.ensure(undefined, "d", { spec, initially: "Stopped" }, { ...few, usage: deleting })._tag).toBe("OverQuota");
    // Asking again for one it has is no new instance.
    expect(Managed.ensure(created("a", { spec, initially: "Stopped" }), "a", { spec, initially: "Stopped" }, few)._tag).toBe("Unchanged");
    // Without a count of its own, a grant allows the ceiling.
    expect(Managed.maxInstances(grant)).toBe(instanceCeiling);
    const full: Managed.Usage = { ...nothing, instances: instanceCeiling };
    expect(Managed.ensure(undefined, "d", { spec, initially: "Stopped" }, conditions(1_000, full))._tag).toBe("OverQuota");
    expect(Managed.ensure(undefined, "d", { spec, initially: "Stopped" }, conditions(1_000, { ...full, instances: instanceCeiling - 1 }))._tag).toBe("Created");
  });

  test("mounts a volume once, at its size, on the host that holds it", () => {
    const world = created("main", { spec: withWorld });
    const records: ReadonlyArray<readonly [string, Managed.VolumeRecord]> = [["world", { host, sizeMiB: 5120, keyBound: true }]];
    expect(Managed.ensure(undefined, "copy", { spec: withWorld }, conditions(1_000, Managed.usage([world], records, undefined)))._tag).toBe("Conflict");
    // Free once its instance is gone: the next one by any name mounts it.
    const free = Managed.usage([], records, undefined);
    const again = Managed.ensure(undefined, "copy", { spec: withWorld }, conditions(1_000, free));
    expect(again._tag === "Created" ? again.volumes : undefined).toEqual([]);
    expect(Managed.ensure(undefined, "copy", { spec: { ...spec, volumes: { "/data": { name: "world", sizeMiB: 6000 } } } }, conditions(1_000, free))._tag).toBe("Conflict");
    const elsewhere = Managed.usage([], [["world", { host: "other", sizeMiB: 5120, keyBound: false }]], undefined);
    expect(Managed.ensure(undefined, "copy", { spec: withWorld }, conditions(1_000, elsewhere))._tag).toBe("Conflict");
    const twice: Spec = { ...spec, volumes: { "/a": { name: "x", sizeMiB: 256 }, "/b": { name: "x", sizeMiB: 256 } } };
    expect(Managed.ensure(undefined, "twice", { spec: twice }, conditions(1_000))._tag).toBe("Conflict");
  });
});

describe("usage", () => {
  test("counts what the other instances are to run, and every volume", () => {
    const running = created("a", { spec });
    const stopped = created("b", { spec: withWorld, initially: "Stopped" });
    const tombstone: Managed.Tombstone = { name: "c", gone: true, generation: 1, resourceVersion: 1 };
    const used = Managed.usage([running, stopped, tombstone], [["world", { host, sizeMiB: 5120, keyBound: false }], ["spare", { host, sizeMiB: 256, keyBound: false }]], "x");
    expect([used.running, used.memoryMiB, used.volumeMiB, used.volumes.get("world")?.usedBy, used.volumes.get("spare")?.usedBy]).toEqual([1, 1024, 5376, "b", undefined]);
    expect(Managed.usage([running, stopped], [], "a").running).toBe(0);
  });

  test("counts only what the host said of the current generation", () => {
    const running = observed(created("a", { spec }), "Running");
    const replaced = { ...running, generation: 2, desired: "Stopped" as const };
    // The host saw generation 1 run, and nothing of generation 2 yet: generation 2 takes nothing.
    expect(Managed.idle(replaced)).toBe(true);
    expect(Managed.idle({ ...running, desired: "Stopped" })).toBe(false);
    expect(Managed.idle(observed(replaced, "Stopped"))).toBe(true);
  });

  test("counts an instance that stops or is deleted until its host saw nothing run", () => {
    const stopping = { ...observed(created("a", { spec: { ...spec, resources: { memoryMiB: 2048 } } }), "Running"), desired: "Stopped" as const };
    const terminating = { ...observed(created("b", { spec }), "Running"), desired: "Gone" as const };
    const used = Managed.usage([stopping, terminating], [], undefined);
    expect([used.running, used.memoryMiB]).toEqual([2, 3072]);
    const done = Managed.usage([observed(stopping, "Stopped"), observed(terminating, "Gone")], [], undefined);
    expect([done.running, done.memoryMiB]).toEqual([0, 0]);
    // So a wake that would pass the grant while the other still runs waits for it.
    const sleeping = created("c", { spec, initially: "Stopped" });
    const others = Managed.usage([stopping, terminating], [], "c");
    expect(Managed.set(sleeping, { desired: "Running" }, undefined, conditions(2_000, others))._tag).toBe("OverQuota");
    expect(Managed.set(sleeping, { desired: "Running" }, undefined, conditions(2_000, done))._tag).toBe("Set");
  });
});

describe("set", () => {
  const change = (slot: Managed.Slot, what: Change, on?: Instance, usage = nothing, now = 2_000) => Managed.set(slot, what, on, conditions(now, usage));

  test("refuses an instance that is not there or being deleted", () => {
    const slot = created("main", { spec });
    expect(Managed.set(undefined, {}, undefined, conditions(2_000))._tag).toBe("NotFound");
    expect(Managed.set({ name: "main", gone: true, generation: 1, resourceVersion: 1 }, {}, undefined, conditions(2_000))._tag).toBe("NotFound");
    const removed = Managed.remove(slot, undefined, at(2_000));
    expect(removed._tag === "Removed" ? change(removed.slot, { desired: "Stopped" })._tag : "").toBe("NotFound");
  });

  test("compares and sets by revision, which status that moves the resource version leaves as it is", () => {
    const slot = created("main", { spec }, 1_000);
    // Shown again with another member and phase: a new resource version, the same revision.
    const busy = Managed.shown(bound(slot), { phase: "Joined" }, 7, at(1_500));
    if (busy === undefined) throw new Error("not shown");
    expect([busy.resourceVersion, busy.revision]).toEqual([1_500, 1_000]);
    expect(change(busy, { labels: { a: "b" }, ifRevision: 1_500 })._tag).toBe("Conflict");
    const set = change(busy, { labels: { a: "b" }, ifRevision: 1_000 });
    expect(set._tag === "Set" ? [set.changed, set.slot.resourceVersion, set.slot.revision, set.slot.labels] : []).toEqual([true, 2_000, 2_000, { a: "b" }]);
    // A delete moves it too.
    const removed = Managed.remove(busy, undefined, at(3_000));
    expect(removed._tag === "Removed" ? removed.slot.revision : 0).toBe(3_000);
  });

  test("changes nothing, not even the resource version, when nothing differs", () => {
    const slot = created("main", { spec: kind, labels: { a: "b" } });
    const set = change(slot, { desired: "Running", labels: { a: "b" }, spec: { ...kind, input: { mode: "solo", map: "castle" } }, wake: "onRoute" });
    expect(set).toEqual({ _tag: "Set", slot, changed: false, volumes: [] });
  });

  test("labels and wake change in place: same generation, same key", () => {
    const slot = bound(created("main", { spec }));
    const set = change(slot, { labels: { game: "bedwars" }, wake: "manual" });
    if (set._tag !== "Set") throw new Error(set._tag);
    expect([set.slot.generation, set.slot.member, set.slot.wake, set.slot.since, set.retired]).toEqual([1, slot.member, "manual", slot.since, undefined]);
    // The member's membership gets the new labels.
    expect(set.relabel).toEqual(slot.member);
    const wakeOnly = change(slot, { wake: "manual" });
    expect(wakeOnly._tag === "Set" ? wakeOnly.relabel : "refused").toBeUndefined();
    const unboundSlot = change(created("other", { spec }), { labels: { game: "bedwars" } });
    expect(unboundSlot._tag === "Set" ? unboundSlot.relabel : "refused").toBeUndefined();
    // A new spec takes the key out instead: nothing to relabel.
    const replaced = change(slot, { labels: { game: "bedwars" }, spec: kind });
    expect(replaced._tag === "Set" ? [replaced.relabel, replaced.retired?.id] : []).toEqual([undefined, key("a")]);
  });

  test("labels of the registry's are refused before they get here", () => {
    const refused = (labels: Record<string, string>) => !Schema.is(ChangeSchema)({ labels });
    expect(refused({ "minekube.com/instance": "other" })).toBe(true);
    expect(refused({ "minekube.com/platform": "paper" })).toBe(true);
    expect(refused({ "minekube.com/entry": "true", game: "bedwars" })).toBe(false);
  });

  test("stops an instance unless players are on it, then only by force", () => {
    const slot = bound(created("main", { spec }));
    expect(change(slot, { desired: "Stopped" }, member({ load: { ready: true, players: 3, maxPlayers: 20 } }))._tag).toBe("Occupied");
    const forced = change(slot, { desired: "Stopped", force: true }, member({ load: { ready: true, players: 3, maxPlayers: 20 } }));
    const empty = change(slot, { desired: "Stopped" }, member(), nothing, 3_000);
    // Players on a member that is offline are not counted: it is gone already.
    const offline = change(slot, { desired: "Stopped" }, member({ online: false, load: { ready: true, players: 3, maxPlayers: 20 } }));
    expect([forced._tag, offline._tag]).toEqual(["Set", "Set"]);
    if (empty._tag !== "Set") throw new Error(empty._tag);
    // Stopped keeps the generation and the key: a woken instance needs no new token.
    expect([empty.slot.desired, empty.slot.generation, empty.slot.member, empty.slot.since, empty.retired]).toEqual(["Stopped", 1, slot.member, 3_000, undefined]);
  });

  test("starts an instance within the grant, and its start time begins again", () => {
    const slot = created("main", { spec, initially: "Stopped" }, 1_000);
    const others = Managed.usage([created("a", { spec }), created("b", { spec })], [], "main");
    expect(change(slot, { desired: "Running" }, undefined, others)._tag).toBe("OverQuota");
    expect(Managed.set(slot, { desired: "Running" }, undefined, unhosted(2_000))._tag).toBe("NoHost");
    const started = change(slot, { desired: "Running" }, undefined, nothing, 9_000);
    expect(started._tag === "Set" ? [started.slot.desired, started.slot.since] : []).toEqual(["Running", 9_000]);
  });

  test("an instance that runs keeps running when the grant shrank", () => {
    const slot = created("main", { spec });
    const crowded = Managed.usage([created("a", { spec }), created("b", { spec })], [], "main");
    expect(change(slot, { labels: { a: "b" } }, undefined, crowded)._tag).toBe("Set");
  });

  test("a new spec is a new generation: the key is unbound for its network to take out, the token voided", () => {
    const enrolled = Managed.enroll(bound(created("main", { spec: withWorld })), 1, host, "digest", at(1_500), key("a"));
    if (enrolled._tag !== "Token") throw new Error(enrolled._tag);
    const slot = bound(enrolled.slot, key("b"), 4);
    const world = Managed.usage([slot], [["world", { host, sizeMiB: 5120, keyBound: true }]], "main");
    const replaced = change(slot, { spec: { ...withWorld, resources: { memoryMiB: 2048 } } }, member({ id: key("b") }), world, 5_000);
    if (replaced._tag !== "Set") throw new Error(replaced._tag);
    expect([replaced.slot.generation, replaced.slot.member, replaced.slot.enroll, replaced.slot.since]).toEqual([2, undefined, undefined, 5_000]);
    expect(replaced.retired).toEqual({ id: key("b"), epoch: 4, generation: 1, volumeless: false });
    // Its own volume is no conflict, and exists already.
    expect(replaced.volumes).toEqual([]);
  });

  test("a new spec with players on is Occupied without force, and must be served and fit", () => {
    const slot = bound(created("main", { spec }));
    const busy = member({ load: { ready: true, players: 1, maxPlayers: 20 } });
    expect(change(slot, { spec: kind }, busy)._tag).toBe("Occupied");
    expect(change(slot, { spec: kind, force: true }, busy)._tag).toBe("Set");
    expect(change(slot, { spec: { ...spec, version: "1.21.8" } })._tag).toBe("Unsupported");
    expect(change(slot, { spec: { ...spec, resources: { memoryMiB: 8192 } } })._tag).toBe("OverQuota");
    const full = Managed.usage([], [["big", { host, sizeMiB: 9_000, keyBound: false }]], "main");
    expect(change(slot, { spec: withWorld }, undefined, full)._tag).toBe("OverQuota");
  });

  test("a new spec of a stopped instance keeps it stopped, counting only its volumes", () => {
    const slot = created("main", { spec, initially: "Stopped" });
    const crowded = Managed.usage([created("a", { spec }), created("b", { spec })], [], "main");
    const set = change(slot, { spec: withWorld }, undefined, crowded);
    expect(set._tag === "Set" ? [set.slot.desired, set.slot.generation, set.volumes.length] : []).toEqual(["Stopped", 2, 1]);
  });
});

describe("remove", () => {
  test("deletes at once: desired Gone, the key unbound", () => {
    const slot = bound(created("round", { spec }), key("c"), 7);
    const removed = Managed.remove(slot, undefined, at(4_000, 40));
    if (removed._tag !== "Removed") throw new Error(removed._tag);
    expect([removed.slot.desired, removed.slot.member, removed.slot.resourceVersion, removed.changed]).toEqual(["Gone", undefined, 40, true]);
    expect(removed.retired).toEqual({ id: key("c"), epoch: 7, generation: 1, volumeless: true });
    // Again: nothing more to do.
    const again = Managed.remove(removed.slot, undefined, at(5_000));
    expect(again).toEqual({ _tag: "Removed", slot: removed.slot, changed: false });
  });

  test("only the generation named, if one is", () => {
    const slot = created("round", { spec });
    expect(Managed.remove(slot, 2, at(2_000))._tag).toBe("Conflict");
    expect(Managed.remove(slot, 1, at(2_000))._tag).toBe("Removed");
    expect(Managed.remove(undefined, undefined, at(2_000))._tag).toBe("NotFound");
    expect(Managed.remove({ name: "round", gone: true, generation: 1, resourceVersion: 1 }, undefined, at(2_000))._tag).toBe("NotFound");
  });
});

describe("enrollment", () => {
  test("a host gets a token for the current generation of an instance it runs", () => {
    const slot = created("round", { spec });
    expect(Managed.enroll(slot, 1, "another host", "d1", at(2_000), undefined)._tag).toBe("NotAssigned");
    expect(Managed.enroll(undefined, 1, host, "d1", at(2_000), undefined)._tag).toBe("NotAssigned");
    expect(Managed.enroll(slot, 2, host, "d1", at(2_000), undefined)._tag).toBe("Fenced");
    const removed = Managed.remove(slot, undefined, at(2_000));
    expect(removed._tag === "Removed" ? Managed.enroll(removed.slot, 1, host, "d1", at(2_000), undefined)._tag : "").toBe("NotAssigned");
    const enrolled = Managed.enroll(slot, 1, host, "d1", at(2_000), undefined);
    expect(enrolled).toEqual({ _tag: "Token", slot: { ...slot, enroll: { digest: "d1", generation: 1, expiresAt: 2_000 + Managed.enrollFor } }, expiresAt: 2_000 + Managed.enrollFor });
    expect([Managed.tokenOf(slot), enrolled._tag === "Token" ? Managed.tokenOf(enrolled.slot) : undefined]).toEqual([undefined, "d1"]);
    // A key named to re-key, where none is bound, is no matter: the slot gets its token.
    expect(Managed.enroll(slot, 1, host, "d1", at(2_000), key("z"))).toEqual(enrolled);
  });

  test("a new token voids the one before; with a key bound, only a re-key of that key gets one, and unbinds it", () => {
    const first = Managed.enroll(created("round", { spec }), 1, host, "d1", at(2_000), undefined);
    if (first._tag !== "Token") throw new Error(first._tag);
    const second = Managed.enroll(first.slot, 1, host, "d2", at(3_000), undefined);
    if (second._tag !== "Token") throw new Error(second._tag);
    expect(Managed.enrollment(second.slot, "d1", 3_000, undefined)._tag).toBe("Unknown");
    const held = bound(second.slot, key("a"), 3);
    // Without naming the key, or naming another: the slot keeps it, and the answer names it.
    expect(Managed.enroll(held, 1, host, "d3", at(4_000, 44), undefined)).toEqual({ _tag: "Bound", member: key("a") });
    expect(Managed.enroll(held, 1, host, "d3", at(4_000, 44), key("b"))).toEqual({ _tag: "Bound", member: key("a") });
    const rekeyed = Managed.enroll(held, 1, host, "d3", at(4_000, 44), key("a"));
    if (rekeyed._tag !== "Token") throw new Error(rekeyed._tag);
    expect([rekeyed.slot.member, rekeyed.slot.resourceVersion, Managed.tokenOf(rekeyed.slot)]).toEqual([undefined, 44, "d3"]);
    expect(rekeyed.retired).toEqual({ id: key("a"), epoch: 3, generation: 1, volumeless: true });
  });

  test("a host that loses its grant loses the tokens of its instances", () => {
    const enrolled = Managed.enroll(created("round", { spec }), 1, host, "d1", at(2_000), undefined);
    if (enrolled._tag !== "Token") throw new Error(enrolled._tag);
    const voided = Managed.voided(enrolled.slot);
    expect([Managed.tokenOf(voided), Managed.enrollment(voided, "d1", 2_000, undefined)._tag]).toEqual([undefined, "Unknown"]);
  });

  test("a re-key starts the instance over: not Ready with the new key yet, and startWithin from now", () => {
    const ready = Managed.shown(bound(created("round", { spec }, 1_000)), { phase: "Ready" }, 1, at(2_000));
    if (ready === undefined) throw new Error("not marked ready");
    const later = 1_000 + 10 * 60_000;
    const rekeyed = Managed.enroll(ready, 1, host, "d1", at(later, 50), key("a"));
    if (rekeyed._tag !== "Token") throw new Error(rekeyed._tag);
    expect([rekeyed.slot.readyAt, rekeyed.slot.since]).toEqual([undefined, later]);
    const seen = { member: undefined, bundles: undefined, desired: [], host: undefined };
    expect(Managed.phase(rekeyed.slot, seen, later + 1_000).phase).toBe("Pending");
    // Without a member to re-key, a new token changes nothing of the kind.
    const free = Managed.left(ready, key("a"), 1, at(later, 51));
    if (free === undefined) throw new Error("still bound");
    const plain = Managed.enroll(free, 1, host, "d2", at(later, 52), undefined);
    expect(plain._tag === "Token" ? [plain.slot.readyAt, plain.slot.since] : []).toEqual([2_000, 1_000]);
  });

  test("a token lets a key in for its generation until it runs out, labeled with the instance, unless the key holds another instance", () => {
    const enrolled = Managed.enroll(created("round", { spec, labels: { game: "bedwars" } }), 1, host, "d1", at(2_000), undefined);
    if (enrolled._tag !== "Token") throw new Error(enrolled._tag);
    expect(Managed.enrollment(enrolled.slot, "other", 2_000, undefined)._tag).toBe("Unknown");
    expect(Managed.enrollment(enrolled.slot, "d1", enrolled.expiresAt, undefined)._tag).toBe("Unknown");
    const shown = Managed.enrollment(enrolled.slot, "d1", 3_000, undefined);
    if (shown._tag !== "Enrolled") throw new Error(shown._tag);
    // The instance's name is no granted label: the registry shows it from the membership (`Instances.view`).
    expect(shown.grant).toEqual({ labels: { game: "bedwars" }, instance: { name: "round", generation: 1, token: "d1" } });
    // Showing it holds nothing: any key may show it until one is admitted with it (`bind` spends it).
    expect(Managed.enrollment(enrolled.slot, "d1", 3_000, undefined)._tag).toBe("Enrolled");
    expect(Managed.enrollment(Managed.bind(enrolled.slot, key("a"), 1, at(3_000)), "d1", 3_000, undefined)._tag).toBe("Unknown");
    // A key bound to another instance never gets this one's grant.
    expect(Managed.enrollment(enrolled.slot, "d1", 3_000, "lobby")._tag).toBe("Unknown");
    // A new generation voids it.
    const replaced = Managed.set(enrolled.slot, { spec: kind }, undefined, conditions(4_000));
    expect(replaced._tag === "Set" ? Managed.enrollment(replaced.slot, "d1", 4_000, undefined)._tag : "").toBe("Unknown");
  });

  test("the network admits a key only as the current generation's one key (place, fits)", () => {
    const enrolled = Managed.enroll(created("round", { spec }), 1, host, "d1", at(2_000), undefined);
    if (enrolled._tag !== "Token") throw new Error(enrolled._tag);
    const asked = (stored: Managed.Stored | undefined, id: string, instance: Managed.InstanceGrant = { name: "round", generation: 1, token: "d1" }, bound?: string, now = 3_000) =>
      Membership.fits(Managed.place(stored, instance, id, bound, now));
    expect(asked(enrolled.slot, key("a"))).toBe(true);
    // A token that ran out between showing it and the admission.
    expect(asked(enrolled.slot, key("a"), undefined, undefined, enrolled.expiresAt)).toBe(false);
    // A token the slot replaced, or of an earlier generation.
    expect(asked(enrolled.slot, key("a"), { name: "round", generation: 1, token: "d0" })).toBe(false);
    expect(asked(enrolled.slot, key("a"), { name: "round", generation: 0, token: "d1" })).toBe(false);
    // Bound: the key itself again, as its join is asked again; no other.
    const slot = Managed.bind(enrolled.slot, key("a"), 5, at(3_000, 33));
    expect([slot.member, slot.enroll, slot.resourceVersion]).toEqual([{ id: key("a"), epoch: 5 }, undefined, 33]);
    expect(asked(slot, key("a"))).toBe(true);
    expect(asked(slot, key("b"))).toBe(false);
    // A key bound to another instance is refused, rather than taken from it: it holds one instance at a time.
    expect(asked(enrolled.slot, key("a"), undefined, "lobby")).toBe(false);
    expect(asked(slot, key("a"), undefined, "round")).toBe(true);
    // Deleted.
    expect(asked(undefined, key("a"))).toBe(false);
    const removed = Managed.remove(enrolled.slot, undefined, at(3_000));
    expect(removed._tag === "Removed" ? asked(removed.slot, key("a")) : true).toBe(false);
  });

  test("Membership answers Fenced before anything else for a key that does not fit", () => {
    const seat: Membership.Seat = { left: 0 };
    const place = Managed.place(undefined, { name: "round", generation: 1, token: "d1" }, key("a"), undefined, 2_000);
    expect(Membership.admission(seat, { epoch: 1, ruleGone: false, instance: place })).toEqual({ _tag: "Fenced" });
    const enrolled = Managed.enroll(created("round", { spec }), 1, host, "d1", at(2_000), undefined);
    if (enrolled._tag !== "Token") throw new Error(enrolled._tag);
    const fits = Managed.place(enrolled.slot, { name: "round", generation: 1, token: "d1" }, key("a"), undefined, 2_000);
    expect(Membership.admission(seat, { epoch: 1, ruleGone: false, instance: fits })).toEqual({ _tag: "Admitted" });
    expect(Membership.admission({ left: 3 }, { epoch: 2, ruleGone: false, instance: fits })).toEqual({ _tag: "Stale", floor: 3 });
  });
});

describe("retired keys", () => {
  test("one the directory was not done with waits before the network asks about it again", () => {
    const retired: Managed.Retired = { id: key("a"), epoch: 3, generation: 1, volumeless: true };
    expect(Managed.due(retired, 0)).toBe(true);
    const waiting = Managed.postponed(retired, 1_000);
    expect([Managed.due(waiting, 1_000), Managed.due(waiting, 1_000 + Managed.askAgainAfter - 1), Managed.due(waiting, 1_000 + Managed.askAgainAfter)]).toEqual([false, false, true]);
  });
});

describe("left", () => {
  test("unbinds the key the network let go by its admission or a later one, and no other", () => {
    const slot = bound(created("main", { spec }), key("a"), 4);
    expect(Managed.left(slot, key("b"), 9, at(5_000))).toBeUndefined();
    expect(Managed.left(slot, key("a"), 3, at(5_000))).toBeUndefined();
    const out = Managed.left(slot, key("a"), 4, at(5_000, 50));
    expect([out?.member, out?.resourceVersion]).toEqual([undefined, 50]);
    expect(out === undefined ? undefined : Managed.assigned(out).enroll).toBe(true);
    expect(Managed.left(created("free", { spec }), key("a"), 4, at(5_000))).toBeUndefined();
  });
});

describe("observe", () => {
  test("takes its own host's word for the current generation only", () => {
    const slot = created("main", { spec }, 1_000);
    const saw = (state: Observed["state"], generation = 1): Observed => ({ name: "main", generation, state });
    expect(Managed.observe(slot, "another host", saw("Running"), at(2_000))._tag).toBe("Unchanged");
    expect(Managed.observe(slot, host, saw("Running", 2), at(2_000))._tag).toBe("Unchanged");
    expect(Managed.observe(undefined, host, saw("Running"), at(2_000))._tag).toBe("Unchanged");
    const running = Managed.observe(slot, host, saw("Running"), at(2_000, 20));
    expect(running).toEqual({ _tag: "Observed", stored: { ...slot, observed: saw("Running"), resourceVersion: 20 } });
    expect(running._tag === "Observed" ? Managed.observe(running.stored, host, saw("Running"), at(3_000))._tag : "").toBe("Unchanged");
    const failed = Managed.observe(slot, host, { ...saw("Failed"), reason: "CrashLoop" }, at(3_000));
    expect(failed._tag === "Observed" && Managed.live(failed.stored) ? failed.stored.observed?.reason : undefined).toBe("CrashLoop");
  });

  test("a deleted instance its host saw gone becomes a tombstone; one that is not deleted stays", () => {
    const slot = created("round", { spec }, 1_000);
    const lost = Managed.observe(slot, host, { name: "round", generation: 1, state: "Gone" }, at(2_000));
    expect(lost._tag === "Observed" && Managed.live(lost.stored)).toBe(true);
    const removed = Managed.remove(slot, undefined, at(2_000));
    if (removed._tag !== "Removed") throw new Error(removed._tag);
    const gone = Managed.observe(removed.slot, host, { name: "round", generation: 1, state: "Gone" }, at(3_000, 30));
    expect(gone).toEqual({ _tag: "Observed", stored: { name: "round", gone: true, generation: 1, resourceVersion: 30 } });
    expect(gone._tag === "Observed" ? Managed.observe(gone.stored, host, { name: "round", generation: 1, state: "Gone" }, at(4_000))._tag : "").toBe("Unchanged");
  });
});

describe("forgettable", () => {
  const retired = (generation: number, volumeless = true): Managed.Retired => ({ id: key("a"), epoch: 1, generation, volumeless });

  test("a retired key without volume, once its host saw its generation gone or moved past it", () => {
    const slot = created("round", { spec }, 1_000);
    expect(Managed.forgettable(slot, retired(1))).toBe(false);
    expect(Managed.forgettable(observed(slot, "Running"), retired(1))).toBe(false);
    expect(Managed.forgettable(observed(slot, "Gone"), retired(1))).toBe(true);
    expect(Managed.forgettable(observed({ ...slot, generation: 2 }, "Starting"), retired(1))).toBe(true);
    expect(Managed.forgettable({ name: "round", gone: true, generation: 1, resourceVersion: 9 }, retired(1))).toBe(true);
    expect(Managed.forgettable({ name: "round", gone: true, generation: 1, resourceVersion: 9 }, retired(2))).toBe(false);
    expect(Managed.forgettable(undefined, retired(1))).toBe(true);
  });

  test("never one whose key lived on a volume", () => {
    expect(Managed.forgettable({ name: "main", gone: true, generation: 3, resourceVersion: 9 }, retired(1, false))).toBe(false);
  });
});

describe("phase", () => {
  const connected = { connected: true, since: 0 };
  const seen = (overrides: Partial<Managed.Seen> = {}): Managed.Seen => ({ member: undefined, bundles: ["b1"], desired: ["b1"], host: connected, ...overrides });
  const running = created("main", { spec: { ...spec, startWithin: 60 } }, 1_000);

  test("Pending until the host starts it, then Starting", () => {
    expect(Managed.phase(running, seen(), 2_000)).toEqual({ phase: "Pending" });
    expect(Managed.phase(observed(running, "Starting"), seen(), 2_000)).toEqual({ phase: "Starting" });
    expect(Managed.phase(observed(running, "Running"), seen(), 2_000)).toEqual({ phase: "Starting" });
    // What the host saw of an earlier generation says nothing.
    expect(Managed.phase({ ...observed(running, "Running"), generation: 2 }, seen(), 2_000)).toEqual({ phase: "Pending" });
  });

  test("Pending with HostLost once its host is away for a minute, and not before", () => {
    const running = created("main", { spec }, 1_000);
    expect(Managed.phase(running, seen({ host: { connected: false, since: 1_500 } }), 1_500 + Managed.hostLostAfter - 1)).toEqual({ phase: "Pending" });
    expect(Managed.phase(running, seen({ host: { connected: false, since: 1_500 } }), 1_500 + Managed.hostLostAfter)).toEqual({ phase: "Pending", reason: "HostLost" });
    expect(Managed.phase(running, seen({ host: undefined }), 2_000)).toEqual({ phase: "Pending" });
  });

  test("Joined while its member is online but not ready, or not running its bundles yet", () => {
    const up = observed(running, "Running");
    expect(Managed.phase(up, seen({ member: member({ load: { ready: false, players: 0, maxPlayers: 20 } }) }), 2_000)).toEqual({ phase: "Joined" });
    expect(Managed.phase(up, seen({ member: member(), bundles: ["b0"] }), 2_000)).toEqual({ phase: "Joined" });
    expect(Managed.phase(up, seen({ member: member(), bundles: ["b1"], desired: ["b1", "b2"] }), 2_000)).toEqual({ phase: "Joined" });
    expect(Managed.phase(up, seen({ member: member(), bundles: undefined }), 2_000)).toEqual({ phase: "Joined" });
  });

  test("Ready: online, ready, running exactly its bundles", () => {
    const up = observed(running, "Running");
    expect(Managed.phase(up, seen({ member: member(), bundles: ["b2", "b1"], desired: ["b1", "b2"] }), 2_000)).toEqual({ phase: "Ready" });
    expect(Managed.phase(up, seen({ member: member(), bundles: undefined, desired: [] }), 2_000)).toEqual({ phase: "Ready" });
    // Ready even past its start time.
    expect(Managed.phase(up, seen({ member: member() }), 1_000_000)).toEqual({ phase: "Ready" });
  });

  test("Failed NeverJoined once not Ready within startWithin, by default 180 s", () => {
    expect(Managed.phase(running, seen(), 1_000 + 60_000)).toEqual({ phase: "Pending" });
    expect(Managed.phase(running, seen(), 1_000 + 60_001)).toEqual({ phase: "Failed", reason: "NeverJoined" });
    expect(Managed.phase(observed(running, "Running"), seen({ member: member({ load: { ready: false, players: 0, maxPlayers: 20 } }) }), 1_000 + 60_001)).toEqual({ phase: "Failed", reason: "NeverJoined" });
    const defaults = created("other", { spec }, 1_000);
    expect(Managed.phase(defaults, seen(), 1_000 + 180_000)).toEqual({ phase: "Pending" });
    expect(Managed.phase(defaults, seen(), 1_000 + 180_001)).toEqual({ phase: "Failed", reason: "NeverJoined" });
  });

  test("Failed as the host saw it, with its reason, whatever the member says", () => {
    expect(Managed.phase(observed(running, "Failed", "CrashLoop"), seen({ member: member() }), 2_000)).toEqual({ phase: "Failed", reason: "CrashLoop" });
    expect(Managed.phase(observed(running, "Failed"), seen(), 2_000)).toEqual({ phase: "Failed" });
  });

  test("Stopping until the host saw it stopped and its member is offline, then Stopped", () => {
    const stopping: Managed.Slot = { ...observed(running, "Running"), desired: "Stopped" };
    expect(Managed.phase(stopping, seen(), 2_000)).toEqual({ phase: "Stopping" });
    // Only what the host said of the current generation counts: of generation 2 it said nothing yet.
    expect(Managed.phase({ ...stopping, generation: 2 }, seen(), 2_000)).toEqual({ phase: "Stopped" });
    expect(Managed.phase(observed(stopping, "Stopped"), seen({ member: member() }), 2_000)).toEqual({ phase: "Stopping" });
    expect(Managed.phase(observed(stopping, "Stopped"), seen({ member: member({ online: false }) }), 2_000)).toEqual({ phase: "Stopped" });
    // A stopped instance never fails for not joining.
    expect(Managed.phase(observed(stopping, "Stopped"), seen(), 10_000_000)).toEqual({ phase: "Stopped" });
  });

  test("Stopped at once when nothing was ever started", () => {
    const fresh = created("main", { spec, initially: "Stopped" }, 1_000);
    expect(Managed.phase(fresh, seen(), 1_000)).toEqual({ phase: "Stopped" });
    expect(Managed.phase(observed(fresh, "Gone"), seen(), 1_000)).toEqual({ phase: "Stopped" });
  });

  test("never NeverJoined once this start was Ready: a restart is Starting, new bundles Joined", () => {
    const up = observed(running, "Running");
    const ready = Managed.shown(up, Managed.phase(up, seen({ member: member() }), 2_000), 1, at(2_000, 20));
    if (ready === undefined) throw new Error("not marked ready");
    expect([ready.readyAt, ready.resourceVersion]).toEqual([2_000, 20]);
    // Marked once; shown again only when it shows otherwise, with a new resourceVersion but its first readyAt.
    expect(Managed.shown(ready, { phase: "Ready" }, 1, at(3_000))).toBeUndefined();
    const joined = Managed.shown({ ...up, shown: 2 }, { phase: "Joined" }, 2, at(3_000));
    expect(joined).toBeUndefined();
    const players = Managed.shown(ready, { phase: "Ready" }, 3, at(3_000, 30));
    expect(players === undefined ? [] : [players.readyAt, players.resourceVersion, players.shown]).toEqual([2_000, 30, 3]);
    const late = 1_000 + 10 * 60_000;
    // Offline for a moment, long after its start.
    expect(Managed.phase(ready, seen({ member: member({ online: false }) }), late)).toEqual({ phase: "Starting" });
    // Its labels changed, and it does not run the new bundles yet.
    const relabeled = Managed.set(ready, { labels: { game: "bedwars" } }, member(), conditions(late));
    if (relabeled._tag !== "Set") throw new Error(relabeled._tag);
    expect(Managed.phase(relabeled.slot, seen({ member: member(), desired: ["b2"] }), late)).toEqual({ phase: "Joined" });
    // A new start, a stop and a wake, counts from scratch.
    const stopped = Managed.set(ready, { desired: "Stopped" }, member(), conditions(late));
    if (stopped._tag !== "Set") throw new Error(stopped._tag);
    const woken = Managed.set(stopped.slot, { desired: "Running" }, undefined, conditions(late + 1));
    if (woken._tag !== "Set") throw new Error(woken._tag);
    expect(woken.slot.readyAt).toBeUndefined();
    expect(Managed.phase(woken.slot, seen(), late + 1 + 60_001)).toEqual({ phase: "Failed", reason: "NeverJoined" });
  });

  test("Terminating once deleted, until it is a tombstone", () => {
    expect(Managed.phase({ ...running, desired: "Gone" }, seen({ member: member() }), 2_000)).toEqual({ phase: "Terminating" });
  });
});

describe("views", () => {
  test("the API shows the instance in its phase, with its member", () => {
    const slot = created("main", { spec: kind, labels: { a: "b" } }, 1_000);
    expect(Managed.view(slot, { phase: "Failed", reason: "NeverJoined" }, member())).toEqual({
      _tag: "Managed",
      name: "main",
      generation: 1,
      resourceVersion: 1_000,
      revision: 1_000,
      spec: kind,
      labels: { a: "b" },
      desired: "Running",
      priority: 0,
      wake: "onRoute",
      phase: "Failed",
      reason: "NeverJoined",
      host,
      member: member(),
    });
  });

  test("the API shows what its status says besides the phase, as conditions, and none where there are none", () => {
    const slot = created("hub", { spec, wake: "always" }, 1_000);
    const limited = conditionsOf(slot.wake, grant);
    expect(Array.map(limited, ({ type }) => type)).toEqual(["WakeLimited"]);
    expect(Managed.view(slot, { phase: "Ready", conditions: limited }, member()).conditions).toEqual(limited);
    const free = conditionsOf(slot.wake, { ...grant, wake: ["onRoute", "always"] });
    expect(Managed.view(slot, { phase: "Ready", ...(free.length === 0 ? {} : { conditions: free }) }, member())).not.toHaveProperty("conditions");
  });

  test("a host never gets the input, enrolls only while no key is bound, and knows the bound key", () => {
    const slot = created("round", { spec: kind });
    expect(Managed.assigned(slot)).toEqual({ name: "round", generation: 1, spec, desired: "Running", enroll: true });
    expect(Managed.assigned(bound(slot))).toEqual({ name: "round", generation: 1, spec, desired: "Running", enroll: false, member: key("a") });
    const removed = Managed.remove(slot, undefined, at(2_000));
    expect(removed._tag === "Removed" ? Managed.assigned(removed.slot) : undefined).toEqual({ name: "round", generation: 1, spec, desired: "Gone", enroll: false });
  });
});

describe("routeWake", () => {
  const entry = { matchLabels: { "minekube.com/entry": "true" } };
  const sleeping = (name: string, wake: "onRoute" | "manual" = "onRoute") => created(name, { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped", wake });

  test("wakes the first sleeping entry by name, when nothing else takes the player", () => {
    const result = Managed.routeWake([{ slot: sleeping("main-b"), phase: "Stopped" }, { slot: sleeping("main-a"), phase: "Stopped" }], [], entry);
    expect([result.coming, result.wake?.name]).toEqual([false, "main-a"]);
  });

  test("wakes nothing while a matching one comes up, and says so", () => {
    const starting = created("lobby", { spec, labels: { "minekube.com/entry": "true" } });
    for (const phase of ["Pending", "Starting", "Joined"] as const) {
      expect(Managed.routeWake([{ slot: starting, phase }, { slot: sleeping("main"), phase: "Stopped" }], [], entry)).toEqual({ coming: true, wake: undefined });
    }
  });

  test("wakes nothing, and holds no one, while a matching instance is Ready", () => {
    const ready = created("lobby", { spec, labels: { "minekube.com/entry": "true" } });
    expect(Managed.routeWake([{ slot: ready, phase: "Ready" }, { slot: sleeping("main"), phase: "Stopped" }], [], entry)).toEqual({ coming: false, wake: undefined });
  });

  test("wakes nothing while an online member matches", () => {
    const online = member({ labels: { "minekube.com/entry": "true" } });
    expect(Managed.routeWake([{ slot: sleeping("main"), phase: "Stopped" }], [online], entry)).toEqual({ coming: false, wake: undefined });
    // An offline one takes no player.
    expect(Managed.routeWake([{ slot: sleeping("main"), phase: "Stopped" }], [{ ...online, online: false }], entry).wake?.name).toBe("main");
  });

  test("passes over failed, manual, deleted and other instances", () => {
    const failed = created("broken", { spec, labels: { "minekube.com/entry": "true" } });
    const removed = Managed.remove(sleeping("deleted"), undefined, at(2_000));
    const deleted = removed._tag === "Removed" ? [{ slot: removed.slot, phase: "Terminating" as const }] : [];
    const other = created("other", { spec, initially: "Stopped" });
    const result = Managed.routeWake([{ slot: failed, phase: "Failed" }, { slot: sleeping("manual", "manual"), phase: "Stopped" }, ...deleted, { slot: other, phase: "Stopped" }], [], entry);
    expect(result).toEqual({ coming: false, wake: undefined });
  });

  test("selects a managed instance by its name label too, which its member shows", () => {
    const byName = { matchLabels: { "minekube.com/instance": "round" } };
    const result = Managed.routeWake([{ slot: created("round", { spec, initially: "Stopped" }), phase: "Stopped" }], [], byName);
    expect(result.wake?.name).toBe("round");
    // The member of a running one shows the label, as the registry gives it, so the route takes it there.
    const round = bound(created("round", { spec, labels: { game: "bedwars" } }));
    const stored: Instances.Stored = { id: key("a"), labels: {}, platform: "paper", version: "26.3", load: { ready: true, players: 0, maxPlayers: 20 }, addrs: [], seenAt: 1_000 };
    const shown = Instances.view(stored, true, 1_000, [], round.labels, round.name);
    expect(shown.labels["minekube.com/instance"]).toBe("round");
    expect(Managed.routeWake([{ slot: round, phase: "Starting" }], [shown], byName)).toEqual({ coming: false, wake: undefined });
  });
});

describe("unavailable", () => {
  const entry = { matchLabels: { "minekube.com/entry": "true" } };
  const failed = (name: string, reason?: FailReason) => ({ slot: created(name, { spec, labels: { "minekube.com/entry": "true" } }), phased: { phase: "Failed" as const, ...(reason === undefined ? {} : { reason }) } });

  test("says the refusal that keeps the instance to wake asleep, else why the first failed one it picks failed", () => {
    expect(Managed.unavailable([failed("b", "CrashLoop")], entry, "OverQuota")).toBe("OverQuota");
    expect(Managed.unavailable([failed("b", "CrashLoop"), failed("a", "Unschedulable")], entry, undefined)).toBe("Unschedulable");
    // One another selector picks, one that should not run, or one that failed without a reason says nothing.
    const other = { slot: created("other", { spec }), phased: { phase: "Failed" as const, reason: "CrashLoop" as const } };
    const stopped = { slot: created("asleep", { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped" }), phased: { phase: "Failed" as const, reason: "CrashLoop" as const } };
    expect(Managed.unavailable([other, stopped, failed("c")], entry, undefined)).toBeUndefined();
  });
});

describe("routed", () => {
  const entry = { matchLabels: { "minekube.com/entry": "true" } };
  const lobby = bound(created("lobby", { spec, labels: { "minekube.com/entry": "true" } }));
  const stored: Instances.Stored = { id: key("a"), labels: {}, platform: "paper", version: "26.3", load: { ready: true, players: 0, maxPlayers: 20 }, addrs: [], seenAt: 1_000 };
  const shown = Instances.view(stored, true, 1_000, [], lobby.labels, lobby.name);

  test("takes a managed instance's member only once the instance is Ready, and holds the player until then", () => {
    for (const phase of ["Joined", "Starting"] as const) {
      expect(Managed.routed([{ instance: shown, managed: "lobby" }], [{ slot: lobby, phase }], entry)).toEqual({ instances: [], coming: true, wake: undefined });
    }
    expect(Managed.routed([{ instance: shown, managed: "lobby" }], [{ slot: lobby, phase: "Ready" }], entry)).toEqual({ instances: [shown], coming: false, wake: undefined });
  });

  test("takes a joined member as it is, and wakes nothing while one is online", () => {
    const hub = member({ id: key("b"), labels: { "minekube.com/entry": "true" } });
    const sleeping = created("main", { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped" });
    expect(Managed.routed([{ instance: hub }], [{ slot: sleeping, phase: "Stopped" }], entry)).toEqual({ instances: [hub], coming: false, wake: undefined });
    expect(Managed.routed([{ instance: { ...hub, online: false } }], [{ slot: sleeping, phase: "Stopped" }], entry).wake?.name).toBe("main");
  });

  test("a selector picks a managed instance by the system labels its member shows: name, platform and version", () => {
    expect(Managed.labelsOf(lobby)).toEqual({ "minekube.com/entry": "true", "minekube.com/instance": "lobby", "minekube.com/platform": "paper", "minekube.com/version": "26.3" });
  });

  test("lets players reach a managed instance's member only while the instance is Ready", () => {
    const hub = member({ id: key("b") });
    for (const phase of ["Pending", "Starting", "Joined", "Stopping", "Terminating", "Failed"] as const) {
      expect(Managed.eligible([{ instance: shown, managed: "lobby" }, { instance: hub }], [{ slot: lobby, phase }])).toEqual([hub]);
    }
    expect(Managed.eligible([{ instance: shown, managed: "lobby" }, { instance: hub }], [{ slot: lobby, phase: "Ready" }])).toEqual([shown, hub]);
  });

  test("finds an instance by its own hostname's name", () => {
    const byName = { matchLabels: { "minekube.com/instance": "lobby" } };
    expect(Managed.routed([{ instance: shown, managed: "lobby" }], [{ slot: lobby, phase: "Ready" }], byName).instances).toEqual([shown]);
    expect(Managed.routed([{ instance: shown, managed: "lobby" }], [{ slot: lobby, phase: "Ready" }], { matchLabels: { "minekube.com/instance": "other" } }).instances).toEqual([]);
  });
});

describe("hostingFor", () => {
  const second: Managed.HostRecord = { grant: { ...grant, maxRunning: 1 } };

  test("the first granted host by id that the network uses, with what it said it serves", () => {
    expect(Managed.hostingFor([], new Set(), 1_000).hosting).toBeUndefined();
    expect(Managed.hostingFor([["b", second], ["a", { grant, capabilities }]], new Set(["a", "b"]), 1_000).hosting).toEqual({ host: "a", grant, capabilities });
    expect(Managed.hostingFor([["b", second]], new Set(["b"]), 1_000).hosting).toEqual({ host: "b", grant: second.grant, capabilities: undefined });
  });

  test("a host the network does not use, or whose grant ended, is none, and says why", () => {
    const unused = Managed.hostingFor([["a", { grant, capabilities }]], new Set(), 1_000);
    expect(unused.hosting).toBeUndefined();
    expect(unused.why).toContain("mk access add uses host:<id>");
    const ended = Managed.hostingFor([["a", { grant: { ...grant, until: 1_000 } }]], new Set(["a"]), 1_000);
    expect(ended.hosting).toBeUndefined();
    expect(ended.why).toContain("ended at 1970-01-01T00:00:01.000Z");
    // The next one by id serves while the first one's grant ended.
    expect(Managed.hostingFor([["a", { grant: { ...grant, until: 500 } }], ["b", second]], new Set(["a", "b"]), 1_000).hosting?.host).toBe("b");
    // A grant that ends later is in force now.
    expect(Managed.hostingFor([["a", { grant: { ...grant, until: 2_000 } }]], new Set(["a"]), 1_000).hosting?.host).toBe("a");
    // Used with no grant yet: says the host's owner writes one.
    expect(Managed.hostingFor([], new Set(["a"]), 1_000).why).toContain("offers this network no grant");
  });
});

describe("hostSeen", () => {
  test("a host is connected while a socket of it is open, whatever its record says, and away from when one last opened or closed", () => {
    expect(Managed.hostSeen({ grant, openedAt: 500, closedAt: 1_000 }, true, 5_000)).toEqual({ connected: true, since: 5_000 });
    expect(Managed.hostSeen({ grant, openedAt: 500, closedAt: 1_000 }, false, 5_000)).toEqual({ connected: false, since: 1_000 });
    // Its socket went while the object was not running, so it never heard the close: away from the open.
    expect(Managed.hostSeen({ grant, openedAt: 2_000, closedAt: 1_000 }, false, 5_000)).toEqual({ connected: false, since: 2_000 });
    expect(Managed.hostSeen({ grant, openedAt: 2_000 }, false, 5_000)).toEqual({ connected: false, since: 2_000 });
    // Never connected, or not granted: nothing to say, so nothing is lost for it.
    expect(Managed.hostSeen({ grant }, false, 5_000)).toBeUndefined();
    expect(Managed.hostSeen(undefined, false, 5_000)).toBeUndefined();
  });
});

describe("shownSince", () => {
  test("a read stamps only how it showed the slot, and nothing when a set came between the read and the stamp", () => {
    const read = bound(created("main", { spec }, 1_000));
    const ready: Managed.Phased = { phase: "Ready" };
    // A set to Stopped commits between the read, which showed it Ready, and the stamp.
    const stopped = Managed.set(read, { desired: "Stopped", force: true }, undefined, conditions(2_000));
    if (stopped._tag !== "Set") throw new Error(stopped._tag);
    expect(Managed.shownSince(stopped.slot, read, ready, 9, at(3_000))).toBeUndefined();
    // Deleted meanwhile, or gone: nothing either.
    expect(Managed.shownSince({ name: "main", gone: true, generation: 1, resourceVersion: 2_500 }, read, ready, 9, at(3_000))).toBeUndefined();
    // Unchanged: how it was shown, a new resource version and readyAt, and the slot as stored otherwise, its input kept apart.
    const stored = { ...read, spec: { ...read.spec } };
    const stamped = Managed.shownSince(stored, read, ready, 9, at(3_000));
    expect(stamped).toEqual({ ...stored, shown: 9, resourceVersion: 3_000, readyAt: 3_000 });
    expect(stamped?.revision).toBe(read.revision);
  });
});

describe("changesAt", () => {
  test("says when the phase changes by time alone: NeverJoined, HostLost, and nothing for an instance that is not starting", () => {
    const fresh = created("main", { spec }, 1_000);
    const unseen = { member: undefined, bundles: undefined, desired: [], host: undefined };
    const neverJoined = 1_000 + 180 * 1000 + 1;
    expect(Managed.changesAt(fresh, unseen, 2_000)).toBe(neverJoined);
    expect(Managed.phase(fresh, unseen, neverJoined - 1).phase).toBe("Pending");
    expect(Managed.phase(fresh, unseen, neverJoined)).toEqual({ phase: "Failed", reason: "NeverJoined" });
    // Its host went away at 1 500: lost sooner than it would fail.
    const away = { ...unseen, host: { connected: false, since: 1_500 } };
    const lost = Managed.changesAt(fresh, away, 2_000);
    expect(lost !== undefined && lost < neverJoined && Managed.phase(fresh, away, lost).reason === "HostLost").toBe(true);
    expect(Managed.changesAt({ ...fresh, readyAt: 1_500 }, unseen, 2_000)).toBeUndefined();
    expect(Managed.changesAt(fresh, unseen, neverJoined)).toBeUndefined();
    expect(Managed.changesAt(created("idle", { spec, initially: "Stopped" }), unseen, 2_000)).toBeUndefined();
  });
});

describe("tokens", () => {
  test("base32 is RFC 4648's, lowercase and without padding", () => {
    const encode = (text: string) => Managed.base32(new TextEncoder().encode(text));
    expect(Array.map(["", "f", "fo", "foo", "foob", "fooba", "foobar"], encode)).toEqual(["", "my", "mzxq", "mzxw6", "mzxw6yq", "mzxw6ytb", "mzxw6ytboi"]);
  });

  test("an enrollment token is mke_ and 32 random bytes", () =>
    Effect.runPromise(Effect.gen(function* () {
      const [a, b] = yield* Effect.all([Managed.newToken, Managed.newToken], { concurrency: 1 });
      expect(a).toMatch(/^mke_[a-z2-7]{52}$/u);
      expect(a).not.toBe(b);
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto))));
});

describe("sleepStep", () => {
  const base = { since: undefined, now: 100_000, running: true, wakes: true, ready: true, players: 0, afterSeconds: 600 } as const;
  test("starts the time once a server that takes players has none, and stops it after that long", () => {
    expect(Managed.sleepStep(base)).toBe("Start");
    expect(Managed.sleepStep({ ...base, since: 100_000 - 599_999 })).toBe("Keep");
    expect(Managed.sleepStep({ ...base, since: 100_000 - 600_000 })).toBe("Sleep");
  });
  test("starts over with a player, an instance not to run, or a grant without it; a server still starting is not empty yet", () => {
    expect(Managed.sleepStep({ ...base, since: 1, players: 1 })).toBe("Clear");
    expect(Managed.sleepStep({ ...base, since: 1, running: false })).toBe("Clear");
    expect(Managed.sleepStep({ ...base, since: 1, afterSeconds: undefined })).toBe("Clear");
    expect(Managed.sleepStep({ ...base, players: 1 })).toBe("Keep");
    expect(Managed.sleepStep({ ...base, ready: false })).toBe("Keep");
  });
  test("a server that no longer takes players, as one that starts again, starts over: its first report once it does starts the time anew", () => {
    expect(Managed.sleepStep({ ...base, since: 1, ready: false })).toBe("Clear");
    expect(Managed.sleepStep({ ...base, since: undefined })).toBe("Start");
  });
  test("an instance no join wakes (wake: manual) never sleeps so", () => {
    expect(Managed.sleepStep({ ...base, wakes: false })).toBe("Keep");
    expect(Managed.sleepStep({ ...base, wakes: false, since: 1 })).toBe("Clear");
  });
});

describe("routedTo", () => {
  test("names the instances to run that a login's selector picks, whose time with no player starts over", () => {
    const lobby = created("lobby", { spec, labels: { "minekube.com/entry": "true" } });
    const asleep = created("hub", { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped" });
    const arena = created("arena", { spec });
    const entry = { matchLabels: { "minekube.com/entry": "true" } };
    expect(Managed.routedTo([lobby, asleep, arena], entry)).toEqual(["lobby"]);
    expect(Managed.routedTo([lobby, asleep, arena], { matchLabels: { "minekube.com/instance": "arena" } })).toEqual(["arena"]);
  });
});

describe("limits: the effective state within the host's grant", () => {
  const record: Managed.HostRecord = { grant: { maxRunning: 2, maxMemoryMiB: 4096, maxVolumeMiB: 10_240 } };
  const limiting = (overrides: Partial<Managed.Limiting> = {}): Managed.Limiting => ({ hosts: new Map([[host, record]]), uses: new Set([host]), now: 5_000, ...overrides });
  /** An instance as `ensure` creates it at `now`, with its priority. */
  const instance = (name: string, now: number, priority = 0, overrides: Partial<Managed.Slot> = {}): Managed.Slot => ({
    ...created(name, { spec, priority }, now),
    ...overrides,
  });

  test("holds nothing back while the grant has room, and the instances that run are what ask to run", () => {
    const slots = [instance("a", 1_000), instance("b", 2_000), instance("c", 3_000, 0, { desired: "Stopped" })];
    expect(Managed.limits(slots, limiting()).size).toBe(0);
  });

  test("holds the rest back as OverQuota by priority (higher first), then age (older first), then name", () => {
    const slots = [instance("old", 1_000), instance("new", 3_000), instance("vip", 4_000, 5), instance("mid", 2_000)];
    const held = Managed.limits(slots, limiting());
    // Room for two: the high priority one, and the oldest of the others.
    expect([...held]).toEqual([["mid", "OverQuota"], ["new", "OverQuota"]]);
    // A tie of priority and age goes by name.
    const tied = Managed.limits([instance("b", 1_000), instance("a", 1_000), instance("c", 1_000)], limiting());
    expect([...tied]).toEqual([["c", "OverQuota"]]);
  });

  test("takes a strict prefix: a big one that does not fit keeps those after it out, even small ones", () => {
    const big = instance("big", 1_000, 0, { spec: { ...spec, resources: { memoryMiB: 3_500 } } });
    const small = instance("small", 2_000);
    const smaller = instance("smaller", 3_000);
    const held = Managed.limits([smaller, big, small], limiting());
    // 3500 + 1024 is over the 4096 MiB: the second is out, and so is the third, though it alone would fit.
    expect([...held]).toEqual([["small", "OverQuota"], ["smaller", "OverQuota"]]);
  });

  test("counts a held-back instance as asking to run, so it runs again once there is room", () => {
    const slots = [instance("a", 1_000), instance("b", 2_000), instance("c", 3_000)];
    const first = Managed.limited(slots, Managed.limits(slots, limiting()), at(5_000, 9));
    expect(Array.map(first, (slot) => [slot.name, slot.desired, slot.limited, slot.resourceVersion, slot.since])).toEqual([["c", "Stopped", "OverQuota", 9, 5_000]]);
    const [held] = first;
    if (held === undefined) throw new Error("c was not held back");
    expect(Managed.asked(held)).toBe("Running");
    // A bigger grant: the plan takes it back to running, from its start.
    const roomy = Managed.limits([...slots.slice(0, 2), held], limiting({ hosts: new Map([[host, { grant: { ...record.grant, maxRunning: 3 } }]]) }));
    const again = Managed.limited([...slots.slice(0, 2), held], roomy, at(6_000, 10));
    expect(Array.map(again, (slot) => [slot.name, slot.desired, slot.limited, slot.since])).toEqual([["c", "Running", undefined, 6_000]]);
    // Nothing to change where the plan is what the slots are.
    expect(Managed.limited([...slots.slice(0, 2), held], Managed.limits([...slots.slice(0, 2), held], limiting()), at(7_000, 11))).toEqual([]);
  });

  test("a host the network does not use, or with no record, is NoGrant; a grant that ended is GrantExpired", () => {
    const slots = [instance("a", 1_000)];
    expect([...Managed.limits(slots, limiting({ uses: new Set() }))]).toEqual([["a", "NoGrant"]]);
    expect([...Managed.limits(slots, limiting({ hosts: new Map() }))]).toEqual([["a", "NoGrant"]]);
    expect([...Managed.limits(slots, limiting({ hosts: new Map([[host, { grant: { ...record.grant, until: 5_000 } }]]) }))]).toEqual([["a", "GrantExpired"]]);
    expect([...Managed.limits(slots, limiting({ hosts: new Map([[host, { grant: { ...record.grant, until: 5_001 } }]]) }))]).toEqual([]);
  });

  test("changes its reason in place, with a new version, without restarting it", () => {
    const slot = instance("a", 1_000);
    const [none] = Managed.limited([slot], new Map([["a", "NoGrant" as const]]), at(2_000, 3));
    if (none === undefined) throw new Error("not held back");
    const [expired] = Managed.limited([none], new Map([["a", "GrantExpired" as const]]), at(3_000, 4));
    expect([expired?.limited, expired?.resourceVersion, expired?.since, expired?.desired]).toEqual(["GrantExpired", 4, 2_000, "Stopped"]);
  });

  test("a held-back instance shows its status as conditions, and is Stopped while it asks to run", () => {
    const slot = instance("a", 1_000);
    const [held] = Managed.limited([slot], new Map([["a", "OverQuota" as const]]), at(2_000, 3));
    if (held === undefined) throw new Error("not held back");
    expect(Managed.limitCondition(held)?.type).toBe("OverQuota");
    expect(Managed.limitCondition(slot)).toBeUndefined();
    const phased = Managed.phase(held, { member: undefined, bundles: undefined, desired: [], host: undefined }, 3_000);
    expect(phased.phase).toBe("Stopped");
    expect(Managed.view(held, phased, undefined).desired).toBe("Running");
    expect(Managed.assigned(held).desired).toBe("Stopped");
  });

  test("when a grant ends by time alone, it is the earliest end among the hosts the network uses", () => {
    const hosts = new Map<string, Managed.HostRecord>([
      ["a", { grant: { ...record.grant, until: 9_000 } }],
      ["b", { grant: { ...record.grant, until: 7_000 } }],
      ["c", { grant: { ...record.grant, until: 6_000 } }],
      ["d", { grant: { ...record.grant, until: 1_000 } }],
    ]);
    expect(Managed.limitsAt({ hosts, uses: new Set(["a", "b", "d"]), now: 5_000 })).toBe(7_000);
    expect(Managed.limitsAt({ hosts, uses: new Set(["d"]), now: 5_000 })).toBeUndefined();
  });
});

describe("set with a priority and a held-back instance", () => {
  const held = (): Managed.Slot => {
    const slot = created("a", { spec, priority: 1 }, 1_000);
    const [limited] = Managed.limited([slot], new Map([["a", "OverQuota" as const]]), at(2_000, 3));
    if (limited === undefined) throw new Error("not held back");
    return limited;
  };

  test("changes the priority alone, without a restart", () => {
    const slot = created("a", { spec }, 1_000);
    const updated = Managed.set(slot, { priority: 4 }, undefined, conditions(2_000));
    expect(updated._tag === "Set" && updated.changed && updated.slot.priority).toBe(4);
    expect(updated._tag === "Set" && [updated.slot.since, updated.slot.generation]).toEqual([1_000, 1]);
    const same = Managed.set(slot, { priority: 0 }, undefined, conditions(2_000));
    expect(same._tag === "Set" && same.changed).toBe(false);
  });

  test("asking a held-back instance to run changes nothing: the plan decides when it runs", () => {
    const slot = held();
    const asked = Managed.set(slot, { desired: "Running" }, undefined, unhosted(3_000));
    expect(asked._tag === "Set" && asked.changed).toBe(false);
  });

  test("stopping a held-back instance ends the hold: it is stopped, as the network asks, and stays so", () => {
    const slot = held();
    const stopped = Managed.set(slot, { desired: "Stopped" }, undefined, conditions(3_000));
    expect(stopped._tag === "Set" && stopped.changed).toBe(true);
    if (stopped._tag !== "Set") throw new Error(stopped._tag);
    expect([stopped.slot.desired, stopped.slot.limited, Managed.asked(stopped.slot)]).toEqual(["Stopped", undefined, "Stopped"]);
  });

  test("a new spec of a held-back instance stays held back, whatever room the grant has now", () => {
    const slot = held();
    const replaced = Managed.set(slot, { spec: { ...spec, resources: { memoryMiB: 2048 } } }, undefined, conditions(3_000));
    expect(replaced._tag === "Set" && [replaced.slot.generation, replaced.slot.desired, replaced.slot.limited]).toEqual([2, "Stopped", "OverQuota"]);
  });

  test("a held-back instance is not woken by a route", () => {
    const slot = held();
    expect(Managed.routeWake([{ slot, phase: "Stopped" }], [], { matchLabels: {} }).wake).toBeUndefined();
  });
});

describe("refusals say why there is no host", () => {
  test("ensure answers NoHost with the reason of the host choice", () => {
    const refused = Managed.ensure(undefined, "a", { spec }, { ...unhosted(1_000), why: "The grant of h ended at …" });
    expect(refused).toEqual({ _tag: "NoHost", reason: "The grant of h ended at …" });
  });
});
