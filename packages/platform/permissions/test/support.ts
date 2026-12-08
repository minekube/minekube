/** What the tests share: a model like Minekube's, and the same storage built in memory and over SQLite. */
import { expect } from "bun:test";
import { Effect, Layer } from "effect";
import { dual } from "effect/Function";
import * as Engine from "../src/Engine.ts";
import type { StoreError } from "../src/Errors.ts";
import * as Model from "../src/Model.ts";
import * as Outbox from "../src/Outbox.ts";
import type { ObjectRef } from "../src/Ref.ts";
import { ReverseIndex } from "../src/ReverseIndex.ts";
import * as Memory from "../src/Memory.ts";
import * as Sqlite from "../src/Sqlite.ts";
import { type Shard, TupleStore } from "../src/TupleStore.ts";
import { bunDatabase } from "./BunDatabase.ts";

const { computed, direct, exclusion, intersection, through, union } = Model;

/** Networks of an organization, who administers and plays on them, and a CI that deploys by an OIDC rule. */
export const model = Model.make({
  user: {},
  principal: {},
  group: {
    member: direct("user", "group#member"),
  },
  oidc_rule: {
    match: direct("principal"),
  },
  organization: {
    owner: direct("user"),
    member: union(computed("owner"), direct("user", "group#member")),
  },
  network: {
    organization: direct("organization"),
    admin: direct("user", "group#member"),
    banned: direct("user"),
    member: union(computed("admin"), direct("user", "group#member", "user:*"), through("organization", "member")),
    can_join: exclusion(computed("member"), computed("banned")),
    deployer: union(computed("admin"), direct("user", "oidc_rule#match")),
    ranked: intersection(computed("member"), direct("user")),
  },
});

export type Minekube = typeof model.definition;

/** One world of storage, in memory or over SQLite: the engine's layers, and what a test needs to look inside. */
export interface World {
  readonly layer: Layer.Layer<TupleStore | ReverseIndex>;
  readonly limits: Partial<Engine.Limits>;
  /** Delivers every outbox to the index. */
  readonly drain: Effect.Effect<void, StoreError>;
  /** The shards made so far. */
  readonly shards: Effect.Effect<ReadonlyArray<{ readonly shard: Shard; readonly outbox: Outbox.Outbox }>>;
}

/** Which shard owns an object: here the type and, for networks, the id. */
export type Owner = (object: ObjectRef) => string;

export const oneOwner: Owner = () => "all";

/** A shard per network, and one for everything else: as the API would keep them. */
export const perNetwork: Owner = (object) => (object.type === "network" ? `network:${object.id}` : `other:${object.type}`);

export interface WorldOptions {
  readonly owner?: Owner;
  readonly limits?: Partial<Engine.Limits>;
  /** Called for every read of a shard. */
  readonly onRead?: () => void;
}

const observing = (store: TupleStore["Service"], onRead: (() => void) | undefined): TupleStore["Service"] =>
  onRead === undefined
    ? store
    : TupleStore.of({
        shard: (object) =>
          Effect.map(store.shard(object), (shard) => ({
            ...shard,
            read: (filter) => {
              onRead();
              return shard.read(filter);
            },
          })),
      });

/** In memory. */
export const memoryWorld = (options: WorldOptions = {}): Effect.Effect<World> =>
  Effect.map(Memory.cluster(options.owner ?? oneOwner), (cluster) => ({
    layer: Layer.mergeAll(Layer.succeed(TupleStore, observing(cluster.store, options.onRead)), Layer.succeed(ReverseIndex, cluster.index)),
    limits: options.limits ?? {},
    drain: cluster.drain,
    shards: cluster.shards,
  }));

/** Over SQLite, a database for each shard and one for the index, as separate Durable Objects would have. */
export const sqliteWorld = (options: WorldOptions = {}): Effect.Effect<World> =>
  Effect.gen(function* () {
    const owner = options.owner ?? oneOwner;
    const made = new Map<string, Sqlite.SqliteShard>();
    const index = yield* Sqlite.reverseIndex(bunDatabase());
    const store = TupleStore.of({
      shard: (object) =>
        Effect.suspend(() => {
          const id = owner(object);
          const found = made.get(id);
          if (found !== undefined) return Effect.succeed(found.shard);
          return Effect.map(Sqlite.shard({ database: bunDatabase(), id }), (created) => {
            made.set(id, created);
            return created.shard;
          });
        }),
    });
    const shards = Effect.sync(() => [...made.values()]);
    const drain = Effect.flatMap(shards, (all) =>
      Effect.forEach(all, ({ outbox }) => Effect.provideService(Outbox.drain({ outbox }), ReverseIndex, index), { discard: true, concurrency: 1 }));
    return { layer: Layer.mergeAll(Layer.succeed(TupleStore, observing(store, options.onRead)), Layer.succeed(ReverseIndex, index)), limits: options.limits ?? {}, drain, shards };
  }).pipe(Effect.orDie);

/** Makes a world and an engine over the test model in it, which has the world's services: a test is the entry point of its world. */
export const boot = ({ makeWorld, ...options }: WorldOptions & { readonly makeWorld: (options: WorldOptions) => Effect.Effect<World> }): Effect.Effect<{ readonly engine: Engine.Engine<Minekube>; readonly world: World }> =>
  Effect.gen(function* () {
    const world = yield* makeWorld(options);
    const engine = yield* Engine.make(model, world.limits).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is the entry point of its world
      Effect.provide(world.layer),
    );
    return { engine, world };
  });

/** Asserts what an effect succeeds with. */
export const is: {
  <A>(expected: A): <E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A): Effect.Effect<void, E, R>;
} = dual(2, <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A): Effect.Effect<void, E, R> =>
  Effect.map(effect, (actual) => {
    expect(actual).toEqual(expected);
  }));

/** Asserts how an effect fails: the error has these properties. */
export const fails: {
  (expected: Record<string, unknown>): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, A, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, expected: Record<string, unknown>): Effect.Effect<void, A, R>;
} = dual(2, <A, E, R>(effect: Effect.Effect<A, E, R>, expected: Record<string, unknown>): Effect.Effect<void, A, R> =>
  Effect.map(Effect.flip(effect), (error) => {
    expect(error).toMatchObject(expected);
  }));

/** Asserts what an effect succeeds with, as far as `expected` goes. */
export const matches: {
  (expected: Record<string, unknown>): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, expected: Record<string, unknown>): Effect.Effect<void, E, R>;
} = dual(2, <A, E, R>(effect: Effect.Effect<A, E, R>, expected: Record<string, unknown>): Effect.Effect<void, E, R> =>
  Effect.map(effect, (actual) => {
    expect(actual).toMatchObject(expected);
  }));

/** The two storages a property compares. */
export const bothWorlds = (options: WorldOptions = {}) => Effect.all([memoryWorld(options), sqliteWorld(options)], { concurrency: 1 });
