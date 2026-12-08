/**
 * What a stack declares of its instances: the plan's check of an instance against the network's hosts (before any
 * apply), the selector a deployment of bundles by platform gets, and what compiles: Paper bundles run on Paper instances
 * only.
 */
import type { GrantedHost } from "@minekube/network/Instances";
import { Minestom } from "@minekube/minestom";
import { Paper } from "@minekube/paper";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { selectorOf } from "../src/Deployment.ts";
import { checkAgainst } from "../src/Instance.ts";
import * as Minekube from "../src/index.ts";
import { dnsLabelOf } from "../src/Names.ts";
import FixtureMinestom from "./projects/minestom/src/game.ts";
import FixturePaper from "./projects/paper/src/game.ts";

const now = 1_000_000;
const host = (overrides: Partial<GrantedHost> = {}): GrantedHost => ({
  host: "host",
  grant: { maxRunning: 2, maxMemoryMiB: 2048, maxVolumeMiB: 5120 },
  uses: true,
  capabilities: { _tag: "Capabilities", versions: { paper: ["26.3"], minestom: ["2026.12.07a-26.3"] }, classes: ["standard"], memorySnapshot: false },
  connected: true,
  ...overrides,
});

describe("an instance checked against the hosts of its network", () => {
  const props = (spec: ReturnType<typeof Paper.spec>, wake?: "onRoute" | "manual" | "always") => ({ name: "main", spec, ...(wake === undefined ? {} : { wake }) });

  test("passes what the host serves and the grant gives", () => {
    const checked = checkAgainst(props(Paper.spec({ memoryMiB: 1536, volumes: { "/data": { name: "data", sizeMiB: 5120 } } })), [host()], now);
    expect(checked).toEqual({ refused: undefined, conditions: [] });
  });

  test("refuses a version or class the host does not serve, more memory or volumes than the grant gives", () => {
    const refused = (spec: ReturnType<typeof Paper.spec>) => checkAgainst(props(spec), [host()], now).refused;
    expect(refused(Paper.spec({ memoryMiB: 1024, version: "1.21.8" }))).toContain("paper 1.21.8");
    expect(refused(Paper.spec({ memoryMiB: 1024, class: "large" }))).toContain("class large");
    expect(refused(Paper.spec({ memoryMiB: 4096 }))).toContain("4096 MiB of memory");
    expect(refused(Paper.spec({ memoryMiB: 1024, volumes: { "/data": { name: "a", sizeMiB: 4096 }, "/data/b": { name: "b", sizeMiB: 2048 } } }))).toContain("6144 MiB of volumes");
  });

  test("leaves it to the API where the network has no host yet, or the host said nothing of what it serves", () => {
    expect(checkAgainst(props(Paper.spec({ memoryMiB: 1024, version: "1.21.8" })), [], now).refused).toBeUndefined();
    const { capabilities: _, ...silent } = host();
    expect(checkAgainst(props(Paper.spec({ memoryMiB: 1024, version: "1.21.8" })), [silent], now).refused).toBeUndefined();
  });

  test("leaves it to the API where no host is both used by the network and granting it in force: one not used, one without a grant, one whose grant ended", () => {
    const spec = Paper.spec({ memoryMiB: 4096, version: "1.21.8" });
    const { grant: _, ...withoutGrant } = host();
    for (const unusable of [host({ uses: false }), withoutGrant, host({ grant: { maxRunning: 2, maxMemoryMiB: 2048, maxVolumeMiB: 5120, until: now - 1 } })]) {
      expect(checkAgainst(props(spec), [unusable], now).refused).toBeUndefined();
    }
    // The next host that is usable is the one it is checked against.
    expect(checkAgainst(props(spec), [host({ host: "a", uses: false }), host({ host: "b" })], now).refused).toContain("paper 1.21.8");
  });

  test("is no refusal for a wake the grant allows less of, but a WakeLimited condition", () => {
    const limited = checkAgainst(props(Paper.spec({ memoryMiB: 1024 }), "always"), [host()], now);
    expect(limited.refused).toBeUndefined();
    expect(limited.conditions).toEqual([{ type: "WakeLimited", reason: expect.stringContaining("wake always") }]);
    const allowed = host({ grant: { maxRunning: 2, maxMemoryMiB: 2048, maxVolumeMiB: 5120, wake: ["onRoute", "always"] } });
    expect(checkAgainst(props(Paper.spec({ memoryMiB: 1024 }), "always"), [allowed], now).conditions).toEqual([]);
  });
});

describe("an instance's name", () => {
  test("is its resource id as a DNS label", () => {
    expect([dnsLabelOf("main"), dnsLabelOf("ArenaOne"), dnsLabelOf("lobby-1")]).toEqual(["main", "arena-one", "lobby-1"]);
  });
});

describe("the selector of a deployment", () => {
  const lobby = { name: "lobby", platform: "paper", version: "26.3", network: "play" } as const;
  const arena = { name: "arena", platform: "paper", version: "26.3", network: "play" } as const;

  test("names its instances when it runs on instances, and gets the platform label when it runs on a selector", () => {
    expect(selectorOf([lobby, arena], ["paper"])).toBe("minekube.com/instance in (lobby,arena)");
    expect(selectorOf("*", ["paper"])).toBe("minekube.com/platform=paper");
    expect(selectorOf("*", ["velocity"])).toBe("minekube.com/platform=velocity");
    expect(selectorOf("game=bedwars", ["paper"])).toBe("game=bedwars,minekube.com/platform=paper");
    expect(selectorOf("game=bedwars", ["paper", "minestom"])).toBe("game=bedwars,minekube.com/platform in (paper,minestom)");
    expect(selectorOf("game=bedwars", ["paper", "paper"])).toBe("game=bedwars,minekube.com/platform=paper");
  });
});

describe("a deployment", () => {
  test("takes bundles for its platform only, and runs on instances of that platform only", () => {
    const declare = Effect.gen(function* () {
      const lobby = yield* Minekube.Instance("lobby", { network: "play", spec: Paper.spec({ memoryMiB: 1024 }) });
      const arena = yield* Minekube.Instance("arena", { network: "play", spec: Minestom.spec({ memoryMiB: 1024 }) });
      const game = yield* FixturePaper;
      const duels = yield* FixtureMinestom;
      yield* Minekube.Deployment("Lobby", { bundles: [game], network: "play", on: [lobby] });
      yield* Minekube.Deployment("Arena", { bundles: [duels], network: "play", on: [arena] });
      yield* Minekube.Deployment("Selected", { bundles: [game], network: "play", on: "game=lobby" });
      // @ts-expect-error A Paper bundle does not run on a Minestom instance.
      yield* Minekube.Deployment("Wrong", { bundles: [game], network: "play", on: [arena] });
      // @ts-expect-error A Minestom bundle does not run on a Paper instance.
      yield* Minekube.Deployment("Elsewhere", { bundles: [duels], network: "play", on: [lobby] });
      // @ts-expect-error Bundles of two platforms do not run on one instance.
      yield* Minekube.Deployment("Mixed", { bundles: [game, duels], network: "play", on: [lobby] });
    });
    // Declared only, never run: what this test checks is what compiles.
    expect(Effect.isEffect(declare)).toBe(true);
  });

  test("takes an instance's props as the API's request: a spec of a platform, its labels, wake and initial state", () => {
    const declare = Effect.gen(function* () {
      yield* Minekube.Instance("main", { network: "play", spec: Paper.spec({ memoryMiB: 1024 }), labels: { game: "lobby" }, wake: "always", initially: "Stopped" });
      // @ts-expect-error An instance has no props of its own: its name is its id.
      yield* Minekube.Instance("named", { network: "play", name: "other", spec: Paper.spec({ memoryMiB: 1024 }) });
      // @ts-expect-error A spec of no platform is none: the package gives it.
      yield* Minekube.Instance("bare", { network: "play", spec: { version: "26.3", resources: { memoryMiB: 1024 } } });
    });
    expect(Effect.isEffect(declare)).toBe(true);
  });
});
