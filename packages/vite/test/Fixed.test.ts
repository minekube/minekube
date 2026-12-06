/**
 * The fixed instances of `vite.config.ts` as `mk deploy` and `mk dev` ensure them, through the `Instances` service
 * over HTTP, against the API's own instances endpoints served by the test: an API that keeps its instances in memory
 * and refuses a new spec with players on, unless forced, as the real one does.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, test } from "bun:test";
import { NotFound } from "@minekube/network/MinekubeApi";
import { Conflict, InstancesApi, type Managed, Occupied, Spec } from "@minekube/network/Instances";
import { bearer, layer as instancesLayer } from "@minekube/network/InstancesClient";
import { Array, Effect, Layer, Option, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { type Config, decodeConfig } from "../src/Config.ts";
import { apply } from "../src/Fixed.ts";

const sameSpec = Schema.toEquivalence(Spec);

/** The API's instances of one network, in memory; `players` says who is on which. */
const fakeApi = () => {
  const instances = new Map<string, Managed>();
  const players = new Map<string, number>();
  /** Run before each `ensure` and `set`, as a change by someone else that comes in between. */
  const meanwhile: { ensure: () => void; change: () => void } = { ensure: () => undefined, change: () => undefined };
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
        Effect.suspend(() => {
          meanwhile.ensure();
          const found = instances.get(params.ref);
          if (found !== undefined) return sameSpec(found.spec, payload.spec) ? Effect.succeed(found) : Effect.fail(Conflict.make({ reason: `${params.ref} has another spec` }));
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
  return { instances, players, meanwhile, save, server };
};

const project = (instances: Record<string, unknown>) =>
  decodeConfig({ bundles: { lobby: { platform: "paper", entry: "lobby.ts" } }, paper: { version: "26.3" }, instances });

const lobby = { platform: "paper", resources: { memoryMiB: 1024 }, labels: { "minekube.com/entry": "true" } };

/** `apply` of `config` against the fake API at its own address, as `mk deploy` runs it, over fetch as `mk` does. */
const applying = (config: Config, replace: boolean) =>
  Effect.gen(function* () {
    const url = yield* HttpServer.addressFormattedWith(Effect.succeed);
    const instances = instancesLayer({ api: url, network: "play" }).pipe(Layer.provide([bearer(Redacted.make("admin")), FetchHttpClient.layer]));
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the network's instances at the test's own API, as mk provides them.
    return yield* Effect.provide(apply(config, "play", { replace }), instances);
  });

describe("fixed instances", () => {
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
      const bigger = yield* project({ lobby: { ...lobby, resources: { memoryMiB: 2048 } } });
      const refused = yield* Effect.flip(applying(bigger, false));
      expect([refused.refusal, refused.message]).toEqual([
        "Occupied",
        "Players are on lobby, so its new spec in vite.config.ts is not applied: --replace-instances replaces it anyway, and its players are disconnected",
      ]);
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
      const raced = yield* Effect.flip(applying(largest, true));
      expect(raced.refusal).toBe("Conflict");
      // Without players a new spec needs no asking.
      players.delete("lobby");
      const original = yield* project({ lobby });
      const smaller = yield* applying(original, false);
      expect(Option.map(Array.head(smaller.outcomes), ({ change, record }) => [change, record.generation])).toEqual(Option.some(["Replaced", 3]));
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
      const refused = yield* Effect.flip(applying(clash, true));
      expect([refused.refusal, refused.message]).toEqual([
        "ApiError",
        "instances.round-7 in play: round-7 is a bedwars that code made (Instance.define), not a fixed instance: rename instances.round-7 in vite.config.ts, or delete the other with mk instances delete round-7",
      ]);
      meanwhile.ensure = () => {
        made("round-8", round);
        meanwhile.ensure = () => undefined;
      };
      const clashLater = yield* project({ "round-8": lobby });
      const late = yield* Effect.flip(applying(clashLater, true));
      expect(late.message).toContain("round-8 is a bedwars that code made");
      expect(Array.map([instances.get("round-7"), instances.get("round-8")], (record) => [record?.generation, record?.spec.definition])).toEqual([[1, "bedwars"], [1, "bedwars"]]);
    }).pipe(Effect.scoped, Effect.provide(server)));
  });
});
