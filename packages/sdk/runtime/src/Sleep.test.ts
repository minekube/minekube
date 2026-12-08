import { afterEach, describe, expect, test } from "bun:test";
import { type Change, Conflict, type Desired, type Managed, Occupied } from "@minekube/network/Instances";
import { ApiError, Instances } from "@minekube/network/InstancesClient";
import { Effect, Fiber, Layer, References, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { Host } from "./host.ts";
import * as Sleep from "./Sleep.ts";

/** A runtime's host whose connector says which instance this is: `self` as the connector writes it, or none. */
const host = (self: string | null) => {
  const installed: Host = {
    getId: () => "test",
    getRevision: () => "1",
    getPreviousState: () => null,
    getGameTime: () => null,
    schedule: () => ({ close: () => undefined }),
    log: () => undefined,
    report: () => undefined,
    instanceToken: () => null,
    instanceSelf: () => self,
    instanceNetwork: () => "dev",
    apiRequest: () => null,
  };
  globalThis.__minekubeHost = installed;
};

const managed = '{"_tag":"Managed","name":"lobby","generation":1}';

afterEach(() => {
  globalThis.__minekubeHost = undefined;
});

/**
 * The instance `lobby` as the API keeps it: its revision moves with every change, a change at another revision than
 * the one it names is `Conflict`, and stopping it while `occupied` is `Occupied`. `changes` are the changes it made.
 */
const api = (options: { readonly occupied?: boolean; readonly unreachable?: boolean } = {}) => {
  const state = { revision: 7, desired: "Running" as Desired, occupied: options.occupied ?? false, reads: 0 };
  const changes: Array<Change> = [];
  const record = (): Managed => ({
    _tag: "Managed",
    name: "lobby",
    generation: 1,
    resourceVersion: state.revision,
    revision: state.revision,
    spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 2048 } },
    labels: {},
    desired: state.desired,
    wake: "onRoute",
    priority: 0,
    phase: state.desired === "Running" ? "Ready" : "Stopping",
  });
  const unreachable = ApiError.make({ reason: "connection refused" });
  /** Someone else changes the instance: `mk instances`, a wake on route, new labels. */
  const change = (desired: Desired) => {
    state.revision++;
    state.desired = desired;
  };
  const layer = Layer.succeed(Instances, Instances.of({
    get: () =>
      Effect.suspend(() => {
        state.reads++;
        return options.unreachable === true ? Effect.fail(unreachable) : Effect.succeed(record());
      }),
    set: (_, request) =>
      Effect.suspend((): Effect.Effect<Managed, Conflict | Occupied | ApiError> => {
        if (options.unreachable === true) return Effect.fail(unreachable);
        if (request.ifRevision !== undefined && request.ifRevision !== state.revision) {
          return Effect.fail(Conflict.make({ reason: `lobby is at revision ${state.revision}` }));
        }
        if (request.desired === "Stopped" && state.occupied) return Effect.fail(Occupied.make({ reason: "Players are on lobby" }));
        changes.push(request);
        if (request.desired !== undefined) change(request.desired);
        return Effect.succeed(record());
      }),
    ensure: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
    delete: () => Effect.die("unused"),
    watch: () => Stream.die("unused"),
    ready: () => Effect.die("unused"),
  }));
  return { state, changes, change, layer };
};

/** With the API `layer` and the test's clock, without the logs it writes on its way. */
const on = (layer: Layer.Layer<Instances>) => <A, E>(effect: Effect.Effect<A, E, Instances>) =>
  effect.pipe(Effect.provide([layer, TestClock.layer()]), Effect.provideService(References.MinimumLogLevel, "None"));

/** What the server counts each time it is asked: `next` once, then `always`. */
const counting = () => {
  const players = { always: 0, next: [] as Array<number> };
  return { players, count: Effect.sync(() => players.next.shift() ?? players.always) };
};

describe("Sleep.whenEmpty", () => {
  test("stops the instance once no player has been on it for the time given, at the revision it had", () => {
    host(managed);
    const { changes, layer, state } = api();
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      // Empty from the first count, after 10 s: 10 minutes later it goes to sleep, not before.
      yield* TestClock.adjust("10 minutes");
      expect(changes).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 7 }]);
      expect(state.desired).toBe("Stopped");
      // Asleep, it asks once a while whether to run, and changes nothing.
      yield* TestClock.adjust("1 hour");
      expect(changes).toHaveLength(1);
      expect(state.reads).toBeLessThanOrEqual(8);
    }).pipe(on(layer)));
  });

  test("does not stop while a player is on, nor after one who came and went: the time starts over", () => {
    host(managed);
    const { changes, layer } = api();
    const { players, count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("5 minutes");
      // A player for a minute, then one who joined and left between two counts.
      players.always = 1;
      yield* TestClock.adjust("1 minute");
      players.always = 0;
      yield* TestClock.adjust("2 minutes");
      players.next.push(1);
      yield* TestClock.adjust("10 seconds");
      // Empty again from the next count on.
      yield* TestClock.adjust("10 minutes");
      expect(changes).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 7 }]);
    }).pipe(on(layer)));
  });

  test("leaves an instance running that someone changed while it was empty (ifRevision), and the time starts over", () => {
    host(managed);
    const { changes, change, layer, state } = api();
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("5 minutes");
      // New labels, a start by hand, a wake: the revision moves.
      change("Running");
      yield* TestClock.adjust("5 minutes");
      yield* TestClock.adjust("10 seconds");
      expect(state.desired).toBe("Running");
      expect(changes).toEqual([]);
      // Ten more minutes from the next count, at the revision it has now.
      yield* TestClock.adjust("10 minutes");
      expect(changes).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 8 }]);
    }).pipe(on(layer)));
  });

  test("keeps the instance running when the API says players are on (Occupied), and tries again after the time", () => {
    host(managed);
    const { changes, layer, state } = api({ occupied: true });
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("10 minutes");
      yield* TestClock.adjust("10 seconds");
      expect(state.desired).toBe("Running");
      // The player who was logging in has gone again.
      state.occupied = false;
      yield* TestClock.adjust("10 minutes");
      expect(changes).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 7 }]);
    }).pipe(on(layer)));
  });

  test("wakes the instance again when a player came while it went to sleep, at the revision of its own stop", () => {
    host(managed);
    const { changes, layer, state } = api();
    const { players, count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("10 minutes");
      // Empty at the count before the stop, one on at the count after it.
      players.next.push(0, 1);
      yield* TestClock.adjust("10 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 7 }, { desired: "Running", ifRevision: 8 }]);
      expect(state.desired).toBe("Running");
    }).pipe(on(layer)));
  });

  test("does nothing on a server that is no managed instance", () => {
    host('{"_tag":"NotManaged"}');
    const { changes, layer, state } = api();
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Sleep.whenEmpty("10 minutes", count);
      // Without a connector neither.
      host(null);
      yield* Sleep.whenEmpty("10 minutes", count);
      expect(changes).toEqual([]);
      expect(state.reads).toBe(0);
    }).pipe(on(layer)));
  });

  test("waits for its connector to hear which instance it is, however long that takes", () => {
    host('{"_tag":"Unknown"}');
    const { changes, layer } = api();
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("30 seconds");
      host(managed);
      yield* TestClock.adjust("10 minutes");
      expect(changes).toEqual([]);
      yield* TestClock.adjust("20 seconds");
      expect(changes).toEqual([{ desired: "Stopped", ifRevision: 7 }]);
    }).pipe(on(layer)));
  });

  test("never fails when the API cannot be reached, and asks it only once a while", () => {
    host(managed);
    const { layer, state } = api({ unreachable: true });
    const { count } = counting();
    return Effect.runPromise(Effect.gen(function* () {
      const sleeping = yield* Effect.forkChild(Sleep.whenEmpty("10 minutes", count));
      yield* TestClock.adjust("1 hour");
      expect(sleeping.pollUnsafe()).toBeUndefined();
      expect(state.reads).toBeLessThanOrEqual(6);
      yield* Fiber.interrupt(sleeping);
    }).pipe(on(layer)));
  });
});
