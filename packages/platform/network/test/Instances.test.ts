import { BunHttpPlatform, BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Effect, Exit, Record, Schema, String } from "effect";
import { Etag } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiTest } from "effect/http-api";
import { Forbidden } from "../src/Errors.ts";
import { OidcRule } from "../src/Access.ts";
import { InviteRequest } from "../src/Registry.ts";
import {
  Assigned,
  Capabilities,
  Change,
  Conflict,
  conditionsOf,
  effectiveWake,
  EnsureRequest,
  Grant,
  InstanceName,
  InstanceRecord,
  InstanceRef,
  InstancesApi,
  maxInputBytes,
  maxProperties,
  maxVolumes,
  Observed,
  Occupied,
  OverQuota,
  Spec,
  ToHost,
  Unsupported,
  unsupportedBy,
} from "../src/Instances.ts";

const spec: Spec = {
  platform: "minestom",
  version: "2026.10.07-26.2",
  resources: { memoryMiB: 1024, cpuMilli: 500 },
  volumes: { "/data": { name: "main", sizeMiB: 5120 } },
  properties: { "minestom.entity-view-distance": "8" },
  input: { map: "castle", mode: "solo", teams: [1, 2], ranked: false, seed: null },
  startWithin: 60,
};

const member = {
  id: String.repeat("a", 64),
  labels: { "minekube.com/instance": "bedwars-1" },
  online: true,
  load: { ready: true, players: 3, maxPlayers: 16 },
  addrs: ["10.0.0.1:25565"],
};

/** `value` through JSON and back, as it travels. */
const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) => {
  const codec = Schema.fromJsonString(schema);
  return Effect.runSync(Effect.flatMap(Schema.encodeEffect(codec)(value), Schema.decodeUnknownEffect(codec)));
};

const decodes = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: unknown) => Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));

describe("instance names and refs", () => {
  test("a name is a DNS label of at most 63 characters, so never a key id", () => {
    expect(decodes(InstanceName, "bedwars-1a2b3c")).toBe(true);
    expect(decodes(InstanceName, String.repeat("a", 63))).toBe(true);
    for (const bad of ["", "-a", "a-", "A", "a_b", "a.b", String.repeat("a", 64)]) expect(`${bad}: ${decodes(InstanceName, bad)}`).toBe(`${bad}: false`);
  });

  test("a ref is a name or a 64-hex key id", () => {
    expect(decodes(InstanceRef, "main")).toBe(true);
    expect(decodes(InstanceRef, String.repeat("f", 64))).toBe(true);
    expect(decodes(InstanceRef, String.repeat("g", 64))).toBe(false);
  });
});

describe("specs", () => {
  test("travel as JSON unchanged, input included", () => {
    expect(roundTrip(Spec, spec)).toEqual(spec);
    const minimal: Spec = { platform: "paper", version: "26.3", resources: { memoryMiB: 2048 } };
    expect(roundTrip(Spec, minimal)).toEqual(minimal);
  });

  test("refuse what no host could run", () => {
    expect(decodes(Spec, { ...spec, platform: "velocity" })).toBe(false);
    expect(decodes(Spec, { ...spec, version: "latest" })).toBe(false);
    expect(decodes(Spec, { ...spec, resources: { memoryMiB: 128 } })).toBe(false);
    expect(decodes(Spec, { ...spec, volumes: { "/data": { name: "main", sizeMiB: 10 } } })).toBe(false);
    expect(decodes(Spec, { ...spec, startWithin: 5 })).toBe(false);
  });

  test("mount volumes only at normalized paths under /data, at most four", () => {
    const at = (path: string) => decodes(Spec, { ...spec, volumes: { [path]: { name: "main", sizeMiB: 512 } } });
    for (const good of ["/data", "/data/world", "/data/a/b.c", "/data/.minecraft"]) expect(`${good}: ${at(good)}`).toBe(`${good}: true`);
    for (const bad of ["/", "data", "/etc", "/datax", "/data/", "/data//x", "/data/./x", "/data/..", "/data/../etc", "/data/a b", `/data/${String.repeat("a", 260)}`]) {
      expect(`${bad}: ${at(bad)}`).toBe(`${bad}: false`);
    }
    const volumes = (count: number) => Record.fromEntries(Array.map(Array.range(1, count), (index) => [`/data/${index}`, { name: `v${index}`, sizeMiB: 256 }] as const));
    expect(decodes(Spec, { ...spec, volumes: volumes(maxVolumes) })).toBe(true);
    expect(decodes(Spec, { ...spec, volumes: volumes(maxVolumes + 1) })).toBe(false);
  });

  test("bound a class and the JVM system properties", () => {
    expect(decodes(Spec, { ...spec, class: String.repeat("c", 63) })).toBe(true);
    expect(decodes(Spec, { ...spec, class: String.repeat("c", 64) })).toBe(false);
    expect(decodes(Spec, { ...spec, class: "" })).toBe(false);
    const properties = (names: ReadonlyArray<string>, value = "8") => Record.fromEntries(Array.map(names, (name) => [name, value] as const));
    for (const good of ["a", "minestom.entity-view-distance", "com.mojang.eula.agree", "x_y-z.1", String.repeat("n", 64)]) {
      expect(`${good}: ${decodes(Spec, { ...spec, properties: properties([good]) })}`).toBe(`${good}: true`);
    }
    for (const bad of ["", "1a", ".a", "a b", "a=b", "a\n", "minekube.api", "minekube.instance", String.repeat("n", 65)]) {
      expect(`${bad}: ${decodes(Spec, { ...spec, properties: properties([bad]) })}`).toBe(`${bad}: false`);
    }
    expect(decodes(Spec, { ...spec, properties: properties(Array.map(Array.range(1, maxProperties), (index) => `p${index}`)) })).toBe(true);
    expect(decodes(Spec, { ...spec, properties: properties(Array.map(Array.range(1, maxProperties + 1), (index) => `p${index}`)) })).toBe(false);
    expect(decodes(Spec, { ...spec, properties: properties(["a"], String.repeat("v", 128)) })).toBe(true);
    for (const value of [String.repeat("v", 129), "two words", "\"quoted\"", "a;b", "$HOME"]) expect(decodes(Spec, { ...spec, properties: properties(["a"], value) })).toBe(false);
  });

  test("bound what makes a development instance: at most 16 operators, each a player", () => {
    const alex = { id: "36532b5e-c442-4dbb-a24c-c7e55d0f979a", name: "Alex" };
    const development = { operators: [alex], loginServer: true, console: true };
    expect(roundTrip(Spec, { ...spec, development })).toEqual({ ...spec, development });
    expect(decodes(Spec, { ...spec, development: { operators: Array.replicate(alex, 16) } })).toBe(true);
    expect(decodes(Spec, { ...spec, development: { operators: Array.replicate(alex, 17) } })).toBe(false);
    expect(decodes(Spec, { ...spec, development: { operators: [{ id: "not-a-uuid", name: "Alex" }] } })).toBe(false);
  });

  test("take input of at most 64 KiB as JSON", () => {
    // Two quotes around the string.
    expect(decodes(Spec, { ...spec, input: String.repeat("x", maxInputBytes - 2) })).toBe(true);
    expect(decodes(Spec, { ...spec, input: String.repeat("x", maxInputBytes - 1) })).toBe(false);
  });
});

describe("records", () => {
  test("of both kinds travel as JSON unchanged", () => {
    const managed: InstanceRecord = {
      _tag: "Managed",
      name: "bedwars-1",
      generation: 2,
      resourceVersion: 17,
      revision: 12,
      spec,
      labels: { game: "bedwars" },
      desired: "Running",
      wake: "onRoute",
      priority: 3,
      phase: "Failed",
      reason: "NeverJoined",
      host: "system:serviceaccount:cloud-games-system:cloud-games-host",
      conditions: [
        { type: "OverQuota", reason: "The host's grants have room for 2 running instances; this one waits behind instances of higher priority" },
        { type: "NoGrant", reason: "The network uses cloud-games, which offers it nothing yet" },
        { type: "GrantExpired", reason: "The grant ended" },
      ],
      member,
    };
    expect(roundTrip(InstanceRecord, managed)).toEqual(managed);
    // A reason newer than this client still reads, as text, and an observation from a host still has to name a known one.
    expect(roundTrip(InstanceRecord, { ...managed, reason: "SomethingNew" })).toEqual({ ...managed, reason: "SomethingNew" });
    expect(decodes(Observed, { name: "main", generation: 1, state: "Failed", reason: "SomethingNew" })).toBe(false);
    const joined: InstanceRecord = { _tag: "Joined", member };
    expect(roundTrip(InstanceRecord, joined)).toEqual(joined);
  });

  test("requests travel as JSON unchanged", () => {
    const ensure: EnsureRequest = { spec, labels: { "minekube.com/entry": "true" }, initially: "Stopped", wake: "manual" };
    expect(roundTrip(EnsureRequest, ensure)).toEqual(ensure);
    const change: Change = { desired: "Stopped", labels: {}, spec, wake: "onRoute", force: true, ifRevision: 9 };
    expect(roundTrip(Change, change)).toEqual(change);
    expect(roundTrip(Change, {})).toEqual({});
  });
});

describe("labels", () => {
  test("of the registry's are refused wherever a request gives labels, but minekube.com/entry", () => {
    const given = [
      (labels: object) => decodes(EnsureRequest, { spec, labels }),
      (labels: object) => decodes(Change, { labels }),
      (labels: object) => decodes(InviteRequest, { network: "my-game", labels }),
      (labels: object) => decodes(OidcRule, { issuer: "https://issuer", audience: "minekube", subject: "s", labels }),
    ];
    for (const gives of given) {
      expect(gives({ "minekube.com/instance": "lobby" })).toBe(false);
      expect(gives({ "minekube.com/region": "eu", game: "bedwars" })).toBe(false);
      expect(gives({ "minekube.com/entry": "true", game: "bedwars", "example.com/team": "red" })).toBe(true);
    }
  });
});

describe("the host protocol", () => {
  test("never gives a host an instance's input, but its properties", () => {
    const sent: unknown = { name: "bedwars-1", generation: 1, spec, desired: "Running", enroll: true };
    const decoded = Effect.runSync(Schema.decodeUnknownEffect(Assigned)(sent));
    const { input: _, ...hostSpec } = spec;
    expect(decoded.spec).toEqual(hostSpec);
  });

  test("travels as JSON unchanged", () => {
    const { input: _, ...hostSpec } = spec;
    const instance: Assigned = { name: "main", generation: 3, spec: hostSpec, desired: "Gone", enroll: false };
    const snapshot: ToHost = { _tag: "Snapshot", network: "my-game", resourceVersion: 4, instances: [instance] };
    expect(roundTrip(ToHost, snapshot)).toEqual(snapshot);
    const changed: ToHost = { _tag: "Changed", resourceVersion: 5, instance: { ...instance, desired: "Running", enroll: true } };
    expect(roundTrip(ToHost, changed)).toEqual(changed);
    const capabilities: Capabilities = { _tag: "Capabilities", versions: { paper: ["26.3", "1.21.8"], minestom: [] }, classes: ["standard"], memorySnapshot: false };
    expect(roundTrip(Capabilities, capabilities)).toEqual(capabilities);
    const observed: Observed = { name: "main", generation: 3, state: "Failed", reason: "CrashLoop" };
    expect(roundTrip(Observed, observed)).toEqual(observed);
    const grant: Grant = { maxRunning: 4, maxMemoryMiB: 8192, maxVolumeMiB: 20_480 };
    expect(roundTrip(Grant, grant)).toEqual(grant);
    expect(decodes(Grant, { ...grant, maxRunning: -1 })).toBe(false);
  });
});

describe("the instances API", () => {
  const api = HttpApi.make("test").add(InstancesApi);
  const handlers = HttpApiBuilder.group(api, "instances", (handlers) =>
    handlers
      .handle("hosts", () => Effect.succeed([{ host: "host", grant: { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 5120 }, uses: true, connected: true }]))
      .handle("ensure", ({ params }) =>
        params.ref === "full"
          ? Effect.fail(OverQuota.make({ reason: "full" }))
          : params.ref === "old"
          ? Effect.fail(Unsupported.make({ reason: "old" }))
          : Effect.fail(Conflict.make({ reason: "another spec" })))
      .handle("get", () => Effect.succeed({ _tag: "Joined" as const, member }))
      .handle("list", () => Effect.succeed({ resourceVersion: 0, instances: [] }))
      .handle("set", ({ params }) => Effect.fail(params.ref === "busy" ? Occupied.make({ reason: "players" }) : Conflict.make({ reason: "version" })))
      .handle("delete", ({ params }) => (params.ref === "theirs" ? Effect.fail(Forbidden.make({ reason: "another network" })) : Effect.succeed({}))));
  const client = HttpApiTest.groups(api, ["instances"]).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's entry point.
    Effect.provide([handlers, BunServices.layer, BunHttpPlatform.layer, Etag.layer]),
  );
  const refusal = <A, E>(effect: Effect.Effect<A, E>) => Effect.map(Effect.flip(effect), (error) => (typeof error === "object" && error !== null && "_tag" in error ? error._tag : "other"));

  test("tells each refusal from the others by its tag, also two of one status (403: OverQuota and Forbidden)", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const instances = (yield* client).instances;
      const params = (ref: string) => ({ params: { network: "my-game", ref } });
      const refusals = yield* Effect.all([
        refusal(instances.set({ ...params("busy"), payload: { desired: "Stopped" } })),
        refusal(instances.set({ ...params("main"), payload: { ifRevision: 1 } })),
        refusal(instances.ensure({ ...params("full"), payload: { spec } })),
        refusal(instances.ensure({ ...params("old"), payload: { spec } })),
        refusal(instances.ensure({ ...params("main"), payload: { spec } })),
        refusal(instances.delete({ ...params("theirs"), query: {} })),
      ], { concurrency: 1 });
      expect(refusals).toEqual(["Occupied", "Conflict", "OverQuota", "Unsupported", "Conflict", "Forbidden"]);
      const record = yield* instances.get({ ...params(String.repeat("a", 64)), query: { after: 3, wait: 25 } });
      expect(record._tag).toBe("Joined");
      // A key id names no instance to create: refused before it is sent.
      const byKey = yield* refusal(instances.ensure({ ...params(String.repeat("a", 64)), payload: { spec } }));
      expect(byKey).not.toBe("Conflict");
      yield* instances.delete({ ...params("main"), query: { ifGeneration: 2 } });
    }))));
});

describe("what a grant allows an instance to wake as", () => {
  const grant: Grant = { maxRunning: 1, maxMemoryMiB: 1536, maxVolumeMiB: 5120 };

  test("is what it asks for where the grant allows it, else the next weaker mode", () => {
    expect(Array.map(["onRoute", "manual", "always"] as const, (wake) => effectiveWake(wake, grant))).toEqual(["onRoute", "manual", "onRoute"]);
    const always: Grant = { ...grant, wake: ["onRoute", "manual", "always"] };
    expect(Array.map(["onRoute", "manual", "always"] as const, (wake) => effectiveWake(wake, always))).toEqual(["onRoute", "manual", "always"]);
    // A grant with no onRoute leaves manual, the weakest.
    expect(effectiveWake("always", { ...grant, wake: ["manual"] })).toBe("manual");
    expect(Schema.is(Grant)({ ...grant, wake: ["onRoute", "always"] })).toBe(true);
    expect(Schema.is(Grant)({ ...grant, wake: ["sometimes"] })).toBe(false);
  });

  test("says what it limited as a WakeLimited condition, none where nothing is", () => {
    expect(conditionsOf("always", grant)).toEqual([{ type: "WakeLimited", reason: expect.stringContaining("wake always") }]);
    expect(conditionsOf("always", { ...grant, wake: ["onRoute", "always"] })).toEqual([]);
    expect(conditionsOf("onRoute", grant)).toEqual([]);
    expect(conditionsOf("always", undefined)).toEqual([]);
  });
});

describe("what a host serves", () => {
  const capabilities: Capabilities = { _tag: "Capabilities", versions: { paper: ["26.3"], minestom: [] }, classes: ["standard"], memorySnapshot: false };

  test("is why it does not, in the words of the API's refusal, or nothing", () => {
    expect(unsupportedBy(spec, capabilities)).toContain("minestom");
    expect(unsupportedBy({ ...spec, platform: "paper", version: "26.3", class: "large" }, capabilities)).toContain("large");
    expect(unsupportedBy({ ...spec, platform: "paper", version: "26.3" }, capabilities)).toBeUndefined();
    expect(unsupportedBy(spec, undefined)).toBeUndefined();
  });
});
