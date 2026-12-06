/**
 * The one-off move of a Durable Object's storage to admissions by epoch (`Membership.ts`): each object runs it when it
 * starts, before it serves a call, and marks its storage (`storage`), so it runs once. Every server re-joins after it:
 * no old membership or pointer carries over.
 *
 * Remove it, and its calls in `Registry.ts`, once the staging registry has run it: the `Directory`, and every `Network`
 * object on staging woken once since the deploy (each network `mk instances --network <name>` lists, or any call to
 * it, wakes it). Only staging holds records from before; a self-hosted registry starts from this code.
 */
import { Array, Effect } from "effect";

/** What a migration needs of an object's storage. */
export interface Store<R> {
  readonly get: (key: string) => Effect.Effect<unknown, never, R>;
  readonly put: (key: string, value: unknown) => Effect.Effect<unknown, never, R>;
  readonly list: (options: { readonly prefix: string; readonly limit: number; readonly startAfter?: string }) => Effect.Effect<ReadonlyMap<string, unknown>, never, R>;
  readonly delete: (keys: Array<string>) => Effect.Effect<unknown, never, R>;
}

/** The storage version this code writes. */
const version = 2;

/** Records listed and deleted at a time. */
const page = 128;

/** Deletes the records under `prefix` that `drop` picks, a page at a time. */
const sweep = <R>(store: Store<R>, prefix: string, drop: (value: unknown) => boolean) =>
  Effect.gen(function* () {
    let after: string | undefined;
    while (true) {
      const listed = yield* store.list({ prefix, limit: page, ...(after === undefined ? {} : { startAfter: after }) });
      const keys = [...listed.keys()];
      if (keys.length === 0) return;
      const dropped = Array.filter(keys, (key) => drop(listed.get(key)));
      if (dropped.length > 0) yield* store.delete(dropped);
      after = keys[keys.length - 1];
    }
  });

/** Whether any record is under one of `prefixes`. */
const holds = <R>(store: Store<R>, prefixes: ReadonlyArray<string>) =>
  Effect.map(Effect.forEach(prefixes, (prefix) => store.list({ prefix, limit: 1 }), { concurrency: 1 }), (found) => Array.some(found, (listed) => listed.size > 0));

/** Runs `migrate` unless the storage is at `version` already, then marks it. */
const once = <R>(store: Store<R>, migrate: Effect.Effect<unknown, never, R>) =>
  Effect.gen(function* () {
    if ((yield* store.get("storage")) === version) return;
    yield* migrate;
    yield* store.put("storage", version);
  });

const used = (value: unknown) => typeof value === "object" && value !== null && "usedBy" in value;

/**
 * The `Directory`: its old pointers (`key:<id>`, now `pointer:<id>`) and what deployed main kept of invites per key
 * (`invited:<id>`) go, so every key waits for a network again, and every invite used before (`usedBy`) goes, which the
 * old code let its key show again until it ran out.
 */
export const directory = <R>(store: Store<R>) =>
  once(store, Effect.gen(function* () {
    yield* sweep(store, "key:", () => true);
    yield* sweep(store, "invited:", () => true);
    yield* sweep(store, "invite:", used);
  }));

/** What a `Network` kept of its members before (`member:`, `instance:`, and main's `granted:`), or since (`left:`). */
const memberRecords = ["member:", "instance:", "granted:", "left:"];

/**
 * A `Network`: its old members (`member:<id>`, now `membership:<id>`), what they reported (`instance:<id>`) and what
 * main granted them (`granted:<id>`) go. A network that had any is marked taken (`used`) first, so no account takes
 * it (`create`) once nothing of its members is stored, also when the object stops midway.
 */
export const network = <R>(store: Store<R>) =>
  once(store, Effect.gen(function* () {
    if (yield* holds(store, memberRecords)) yield* store.put("used", true);
    for (const prefix of ["member:", "instance:", "granted:"]) yield* sweep(store, prefix, () => true);
  }));

