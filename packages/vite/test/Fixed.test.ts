/**
 * The fixed instances of `vite.config.ts` as `mk deploy` and `mk dev` ensure them, through the `Instances` service
 * over HTTP, against the API's own instances endpoints served by the test: an API that keeps its instances in memory
 * and refuses a new spec with players on, unless forced, as the real one does.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, test } from "bun:test";
import { NotFound } from "@minekube/network/MinekubeApi";
import { Conflict, type Development, InstancesApi, type Managed, Occupied, OverQuota, Spec } from "@minekube/network/Instances";
import { bearer, layer as instancesLayer } from "@minekube/network/InstancesClient";
import { Array, Effect, Layer, Option, Record, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { type Config, decodeConfig } from "../src/Config.ts";
import { apply, InstancesNotApplied } from "../src/Fixed.ts";

const sameSpec = Schema.toEquivalence(Spec);

/** The API's instances of one network, in memory; `players` says who is on which. */
const fakeApi = () => {
  const instances = new Map<string, Managed>();
  const players = new Map<string, number>();
  /** Run before each `ensure` and `set`, as a change by someone else that comes in between. */
  const meanwhile: { ensure: () => void; change: () => void } = { ensure: () => undefined, change: () => undefined };
  /** Whether the network's grant refuses an ensure of `spec`, as the API's quota does. */
  const grant: { refuse: (spec: Spec) => OverQuota | undefined } = { refuse: () => undefined };
  let resourceVersion = 0;
  const save = (record: Omit<Managed, "resourceVersion">) => {
    resourceVersion += 1;
    const saved: Managed = { ...record, resourceVersion };
    instances.set(record.name, saved);
    return saved;
  };
  const api = HttpApi.make("test").add(InstancesApi);
  const handlers = HttpApiBuilder.group(api, "instances", (handlers) =>
    handlers
      .handle("ensure", ({ params, payload }) =>
        Effect.suspend((): Effect.Effect<Managed, Conflict | OverQuota> => {
          meanwhile.ensure();
          const found = instances.get(params.ref);
          if (found !== undefined) return sameSpec(found.spec, payload.spec) ? Effect.succeed(found) : Effect.fail(Conflict.make({ reason: `${params.ref} has another spec` }));
          const over = grant.refuse(payload.spec);
          if (over !== undefined) return Effect.fail(over);
          const desired = payload.initially ?? "Running";
          return Effect.succeed(save({
            _tag: "Managed",
            name: params.ref,
            generation: 1,
            revision: 1,
            spec: payload.spec,
            labels: payload.labels ?? {},
            desired,
            wake: payload.wake ?? "onRoute",
            phase: desired === "Running" ? "Pending" : "Stopped",
          }));
        }))
      .handle("get", ({ params }) => Effect.fromNullishOr(instances.get(params.ref)).pipe(Effect.mapError(() => NotFound.make({ reason: "none" }))))
      .handle("list", () => Effect.sync(() => ({ resourceVersion, instances: Array.fromIterable(instances.values()) })))
      .handle("set", ({ params, payload }) =>
        Effect.suspend((): Effect.Effect<Managed, NotFound | Occupied | Conflict> => {
          meanwhile.change();
          const found = instances.get(params.ref);
          if (found === undefined) return Effect.fail(NotFound.make({ reason: "none" }));
          if (payload.ifRevision !== undefined && payload.ifRevision !== found.revision) {
            return Effect.fail(Conflict.make({ reason: `${params.ref} is at revision ${found.revision}, not ${payload.ifRevision}` }));
          }
          const respec = payload.spec !== undefined && !sameSpec(found.spec, payload.spec);
          if (respec && (players.get(params.ref) ?? 0) > 0 && payload.force !== true) {
            return Effect.fail(Occupied.make({ reason: `Players are on the instance ${params.ref}` }));
          }
          return Effect.succeed(save({
            ...found,
            ...(payload.spec === undefined ? {} : { spec: payload.spec }),
            ...(payload.labels === undefined ? {} : { labels: payload.labels }),
            ...(payload.wake === undefined ? {} : { wake: payload.wake }),
            generation: respec ? found.generation + 1 : found.generation,
            revision: found.revision + 1,
          }));
        }))
      .handle("delete", () => Effect.succeed({})));
  const server = HttpRouter.serve(HttpApiBuilder.layer(api).pipe(Layer.provide(handlers)), { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
  );
  return { instances, players, meanwhile, grant, save, server };
};

const project = (instances: Record<string, unknown>) =>
  decodeConfig({ bundles: { lobby: { platform: "paper", entry: "lobby.ts" } }, paper: { version: "26.3" }, instances });

const lobby = { platform: "paper", resources: { memoryMiB: 1024 }, labels: { "minekube.com/entry": "true" } };

/** `apply` of `config` against the fake API at its own address, as `mk deploy` runs it, over fetch as `mk` does. */
const applying = (config: Config, replace: boolean, development?: Development) =>
  Effect.gen(function* () {
    const url = yield* HttpServer.addressFormattedWith(Effect.succeed);
    const instances = instancesLayer({ api: url, network: "play" }).pipe(Layer.provide([bearer(Redacted.make("admin")), FetchHttpClient.layer]));
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the network's instances at the test's own API, as mk provides them.
    return yield* Effect.provide(apply(config, "play", development === undefined ? { replace } : { replace, development }), instances);
  });

describe("fixed instances", () => {
  test("are development instances where mk dev asks, in their spec, and a new development replaces them as a new spec does", () => {
    const { server } = fakeApi();
    return Effect.runPromise(Effect.gen(function* () {
      const config = yield* project({ lobby });
      const development: Development = { operators: [{ id: "36532b5e-c442-4dbb-a24c-c7e55d0f979a", name: "Alex" }], console: true };
      const created = yield* applying(config, false, development);
      expect(Array.map(created.outcomes, ({ change, record }) => [change, record.spec.development])).toEqual([["Created", development]]);
      const again = yield* applying(config, false, development);
      expect(Array.map(again.outcomes, ({ change }) => change)).toEqual(["Unchanged"]);
      // Logged in as another, who becomes the operator.
      const steve = { id: "8667ba71-b85a-4004-af54-457a9734eed7", name: "Steve" };
      const relogged = yield* applying(config, false, { ...development, operators: [steve] });
      expect(Array.map(relogged.outcomes, ({ change, record }) => [change, record.generation, record.spec.development?.operators])).toEqual([["Replaced", 2, [steve]]]);
      // As mk deploy ensures it: no development in its spec.
      const deployed = yield* applying(config, false);
      expect(Array.map(deployed.outcomes, ({ change, record }) => [change, record.spec.development])).toEqual([["Replaced", undefined]]);
    }).pipe(Effect.scoped, Effect.provide(server)));
  });

  test("are created stopped, left alone when unchanged, and replaced with players on only when asked", () => {
    const { instances, players, meanwhile, server } = fakeApi();
    return Effect.runPromise(Effect.gen(function* () {
      const first = yield* project({ lobby, smp: { ...lobby, labels: {}, wake: "manual" } });
      const created = yield* applying(first, false);
      expect(Array.map(created.outcomes, ({ name, change, record }) => [name, change, record.desired, record.phase, record.wake])).toEqual([
        ["lobby", "Created", "Stopped", "Stopped", "onRoute"],
        ["smp", "Created", "Stopped", "Stopped", "manual"],
      ]);
      const again = yield* applying(first, false);
      expect(Array.map(again.outcomes, ({ change }) => change)).toEqual(["Unchanged", "Unchanged"]);

      // New labels change it in place; a new spec is a new generation, refused while players are on it.
      players.set("lobby", 3);
      const relabeled = yield* project({ lobby: { ...lobby, labels: { "minekube.com/entry": "true", role: "lobby" } } });
      const updated = yield* applying(relabeled, false);
      expect(Array.map(updated.outcomes, ({ change, record }) => [change, record.generation, record.labels])).toEqual([["Updated", 1, { "minekube.com/entry": "true", role: "lobby" }]]);
      expect(updated.unlisted).toEqual(["smp"]);
      // The others are ensured all the same: players on one keep only that one as it is.
      const bigLobby = { ...lobby, resources: { memoryMiB: 2048 } };
      const crowded = yield* project({ lobby: bigLobby, arena: { ...lobby, labels: {} } });
      const held = yield* applying(crowded, false);
      expect(Array.map(held.refused, ({ refusal, message }) => [refusal, message])).toEqual([[
        "Occupied",
        "Players are on lobby, so its new spec in vite.config.ts is not applied: --replace-instances replaces it anyway, and its players are disconnected",
      ]]);
      expect(Array.map(held.outcomes, ({ name, change }) => [name, change])).toEqual([["arena", "Created"]]);
      expect(instances.get("lobby")?.spec.resources.memoryMiB).toBe(1024);
      instances.delete("arena");
      const bigger = yield* project({ lobby: bigLobby });
      const replaced = yield* applying(bigger, true);
      expect(Array.map(replaced.outcomes, ({ change, record }) => [change, record.generation, record.spec.resources.memoryMiB, record.labels])).toEqual([
        ["Replaced", 2, 2048, { "minekube.com/entry": "true" }],
      ]);
      // A change made by someone else between the read and the replace is not overwritten.
      meanwhile.change = () => {
        const current = instances.get("lobby");
        if (current !== undefined) instances.set("lobby", { ...current, revision: current.revision + 1 });
        meanwhile.change = () => undefined;
      };
      const largest = yield* project({ lobby: { ...lobby, resources: { memoryMiB: 3072 } } });
      const raced = yield* applying(largest, true);
      expect(Array.map(raced.refused, ({ refusal }) => refusal)).toEqual(["Conflict"]);
      // Without players a new spec needs no asking.
      players.delete("lobby");
      const original = yield* project({ lobby });
      const smaller = yield* applying(original, false);
      expect(Option.map(Array.head(smaller.outcomes), ({ change, record }) => [change, record.generation])).toEqual(Option.some(["Replaced", 3]));
    }).pipe(Effect.scoped, Effect.provide(server)));
  });

  test("past the network's grant, say what to change in vite.config.ts: the number and how low", () => {
    const { grant, server } = fakeApi();
    return Effect.runPromise(Effect.gen(function* () {
      // What mk init wrote before: more volume than the free grant keeps, which the API refuses for the volume first.
      grant.refuse = (spec) => {
        const volumes = Array.reduce(Record.values(spec.volumes ?? {}), 0, (sum, volume) => sum + volume.sizeMiB);
        return volumes > 2048 ? OverQuota.make({ reason: `This network may keep 2048 MiB of volumes; this would be ${volumes} MiB`, limit: { of: "maxVolumeMiB", most: 2048, would: volumes } }) : undefined;
      };
      const main = { platform: "paper", resources: { memoryMiB: 2048 }, volumes: { "/data": { name: "main", sizeMiB: 5120 } } };
      const config = yield* project({ main });
      const applied = yield* applying(config, false);
      expect(Array.isReadonlyArrayNonEmpty(applied.refused) ? InstancesNotApplied.make({ refused: applied.refused }).message : "").toBe(
        "instances.main in play: This network may keep 2048 MiB of volumes; this would be 5120 MiB. " +
          "Lower instances.main.volumes[\"/data\"].sizeMiB in vite.config.ts to at most 2048 MiB (this network's grant keeps 2048 MiB of volumes), " +
          "or have an admin of the API grant this network more (mk hosts grant)",
      );
      // An API that does not say which limit: its reason alone.
      grant.refuse = () => OverQuota.make({ reason: "This network may keep 2048 MiB of volumes; this would be 5120 MiB" });
      const plain = yield* applying(config, false);
      expect(Array.map(plain.refused, (refused) => refused.message)).toEqual(["instances.main in play: This network may keep 2048 MiB of volumes; this would be 5120 MiB"]);
      // Past the memory it runs at once: memoryMiB, and how low.
      grant.refuse = (spec) =>
        spec.resources.memoryMiB > 1536
          ? OverQuota.make({ reason: `This network may use 1536 MiB of memory at once; this would be ${spec.resources.memoryMiB} MiB`, limit: { of: "maxMemoryMiB", most: 1536, would: spec.resources.memoryMiB } })
          : undefined;
      const memory = yield* applying(config, false);
      // A limit a newer API names: still its reason, with what it is and how far over.
      grant.refuse = () => OverQuota.make({ reason: "This network may use 1 GPU", limit: { of: "maxGpus", most: 1, would: 2 } });
      const unknown = yield* applying(config, false);
      expect(Array.map(unknown.refused, (refused) => refused.message)).toEqual([
        "instances.main in play: This network may use 1 GPU. Ask for less of maxGpus (2, where this network's grant allows 1), or have an admin of the API grant this network more (mk hosts grant)",
      ]);
      expect(Array.map(memory.refused, (refused) => refused.hint)).toEqual([
        "Lower instances.main.resources.memoryMiB in vite.config.ts to at most 1536 MiB (this network's grant runs 1536 MiB at once), or have an admin of the API grant this network more (mk hosts grant)",
      ]);
    }).pipe(Effect.scoped, Effect.provide(server)));
  });

  test("refuse each instance on its own: every refusal is reported, and every other instance is ensured", () => {
    const { instances, players, meanwhile, server } = fakeApi();
    return Effect.runPromise(Effect.gen(function* () {
      const plain = { ...lobby, labels: {} };
      const before = yield* project({ lobby, arena: plain, smp: plain });
      yield* applying(before, false);
      const bigger = { ...plain, resources: { memoryMiB: 2048 } };
      // Players on lobby and arena; smp changed by someone else after the list was read, so its replace is a Conflict.
      players.set("lobby", 1);
      players.set("arena", 2);
      meanwhile.change = () => {
        const smp = instances.get("smp");
        if (smp !== undefined) instances.set("smp", { ...smp, revision: smp.revision + 1 });
        meanwhile.change = () => undefined;
      };
      const after = yield* project({ lobby: { ...bigger, labels: lobby.labels }, arena: bigger, smp: bigger, hub: plain });
      const applied = yield* applying(after, false);
      expect(Array.map(applied.refused, ({ instance, refusal }) => [instance, refusal])).toEqual([["lobby", "Occupied"], ["arena", "Occupied"], ["smp", "Conflict"]]);
      expect(Array.map(applied.outcomes, ({ name, change }) => [name, change])).toEqual([["hub", "Created"]]);
      expect(Array.map(["lobby", "arena", "smp"], (name) => instances.get(name)?.spec.resources.memoryMiB)).toEqual([1024, 1024, 1024]);
      // As mk deploy and mk dev fail with them: all three, in one.
      expect(Array.isReadonlyArrayNonEmpty(applied.refused) ? InstancesNotApplied.make({ refused: applied.refused }).message : "").toStartWith("3 fixed instances are not as vite.config.ts says: Players are on lobby");
    }).pipe(Effect.scoped, Effect.provide(server)));
  });

  test("replace one made after the list was read at the revision they read then, and never one that code made", () => {
    const { instances, meanwhile, save, server } = fakeApi();
    const made = (name: string, spec: Spec) =>
      save({ _tag: "Managed", name, generation: 1, revision: 4, spec, labels: {}, desired: "Running", wake: "onRoute", phase: "Ready" });
    return Effect.runPromise(Effect.gen(function* () {
      // Someone makes arena, with another spec, after the list was read.
      meanwhile.ensure = () => {
        made("arena", { platform: "paper", version: "26.3", resources: { memoryMiB: 512 } });
        meanwhile.ensure = () => undefined;
      };
      const arena = yield* project({ arena: lobby });
      const replaced = yield* applying(arena, false);
      expect(Array.map(replaced.outcomes, ({ change, record }) => [change, record.generation, record.revision, record.spec.resources.memoryMiB])).toEqual([["Replaced", 2, 5, 1024]]);

      // A round a game made with Instance.define stays as it is, listed or made meanwhile.
      const round = { platform: "paper", version: "26.3", resources: { memoryMiB: 1024 }, definition: "bedwars" } as const;
      made("round-7", round);
      const clash = yield* project({ "round-7": lobby });
      const clashed = yield* applying(clash, true);
      expect(Array.map(clashed.refused, ({ refusal, message }) => [refusal, message])).toEqual([[
        "ApiError",
        "instances.round-7 in play: round-7 is a bedwars that code made (Instance.define), not a fixed instance: rename instances.round-7 in vite.config.ts, or delete the other with mk instances delete round-7",
      ]]);
      meanwhile.ensure = () => {
        made("round-8", round);
        meanwhile.ensure = () => undefined;
      };
      const clashLater = yield* project({ "round-8": lobby });
      const late = yield* applying(clashLater, true);
      expect(Array.map(late.refused, ({ message }) => message)).toEqual([expect.stringContaining("round-8 is a bedwars that code made")]);
      expect(Array.map([instances.get("round-7"), instances.get("round-8")], (record) => [record?.generation, record?.spec.definition])).toEqual([[1, "bedwars"], [1, "bedwars"]]);
    }).pipe(Effect.scoped, Effect.provide(server)));
  });
});
