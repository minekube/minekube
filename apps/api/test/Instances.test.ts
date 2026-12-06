import { describe, expect, test } from "bun:test";
import { Array, Record, String } from "effect";
import * as Instances from "../src/Instances.ts";

const stored = (overrides: Partial<Instances.Stored> = {}): Instances.Stored => ({
  id: String.repeat("a", 64),
  labels: { stage: "lobby" },
  platform: "paper",
  version: "26.3",
  load: { ready: true, players: 2, maxPlayers: 20 },
  relay: "http://127.0.0.1:3340/",
  addrs: ["127.0.0.1:50000"],
  seenAt: 1_000,
  ...overrides,
});
const relays = [{ id: String.repeat("b", 64), url: "http://127.0.0.1:3340", region: "eu" }];

describe("view", () => {
  test("adds platform, version and the home relay's region", () => {
    expect(Instances.view(stored(), true, 2_000, relays).labels).toEqual({
      stage: "lobby",
      "minekube.com/platform": "paper",
      "minekube.com/version": "26.3",
      "minekube.com/region": "eu",
    });
  });

  test("an instance cannot set system labels, except the entry label", () => {
    const labels = Instances.view(stored({ labels: { "minekube.com/region": "us", "minekube.com/entry": "true" } }), true, 2_000, []).labels;
    expect(labels["minekube.com/region"]).toBeUndefined();
    expect(labels["minekube.com/entry"]).toBe("true");
  });

  test("labels the registry granted (a rule's, an invite's) win over the instance's own, but not over the registry's", () => {
    const labels = Instances.view(stored({ labels: { stage: "lobby", game: "skywars" } }), true, 2_000, relays, {
      game: "parkour",
      "minekube.com/region": "us",
    }).labels;
    expect(labels).toEqual({
      stage: "lobby",
      game: "parkour",
      "minekube.com/platform": "paper",
      "minekube.com/version": "26.3",
      "minekube.com/region": "eu",
    });
  });

  test("shows the managed instance a member is, by the registry's word only", () => {
    const shown = Instances.view(stored({ labels: { "minekube.com/instance": "fake" } }), true, 2_000, [], { "minekube.com/instance": "granted", game: "bedwars" }, "round");
    expect([shown.labels["minekube.com/instance"], shown.labels.game]).toEqual(["round", "bedwars"]);
    expect(Instances.view(stored({ labels: { "minekube.com/instance": "fake" } }), true, 2_000, []).labels["minekube.com/instance"]).toBeUndefined();
  });

  test("leaves out what the instance does not know", () => {
    const { relay: _, ...unhomed } = stored({ platform: "", version: "" });
    expect(Instances.view(unhomed, true, 2_000, relays).labels).toEqual({ stage: "lobby" });
  });

  test("online while connected and heard from recently", () => {
    expect(Instances.view(stored(), true, 2_000, relays).online).toBe(true);
    expect(Instances.view(stored(), false, 2_000, relays).online).toBe(false);
    expect(Instances.view(stored(), true, 1_000 + Instances.offlineAfter, relays).online).toBe(false);
  });
});

describe("entries and select", () => {
  const view = (labels: Record.ReadonlyRecord<string, string>, connected = true) =>
    Instances.view(stored({ labels, id: Array.join(Array.map(Record.toEntries(labels), ([key, value]) => `${key}=${value}`), ",") }), connected, 2_000, relays);
  const proxy = view({ "minekube.com/entry": "true" });
  const lobby = view({ stage: "lobby" });
  const offline = view({ "minekube.com/entry": "true", stage: "lobby" }, false);

  test("players who type the address go to online entries", () => {
    expect(Instances.entries([proxy, lobby, offline])).toEqual([proxy]);
  });

  test("a selector picks online instances, system labels included", () => {
    expect(Instances.select([proxy, lobby, offline], { matchLabels: { stage: "lobby" } })).toEqual([lobby]);
    expect(Instances.select([proxy, lobby], { matchLabels: { "minekube.com/region": "eu" } })).toEqual([proxy, lobby]);
  });
});

describe("routeOf", () => {
  test("the subdomain under the network domain names the network", () => {
    expect(Instances.routeOf("alpha.minekube.net", "minekube.net", undefined)).toEqual({ network: "alpha" });
  });

  test("one more label names a managed instance of it, by its own hostname", () => {
    expect(Instances.routeOf("round-1.alpha.minekube.net", "minekube.net", undefined)).toEqual({ network: "alpha", instance: "round-1" });
    expect(Instances.routeOf("main.dev.localhost", "localhost", "dev")).toEqual({ network: "dev", instance: "main" });
  });

  test("anything else goes to the fallback", () => {
    expect(Instances.routeOf("localhost", "minekube.net", "dev")).toEqual({ network: "dev" });
    expect(Instances.routeOf("a.b.c.minekube.net", "minekube.net", undefined)).toBeUndefined();
    expect(Instances.routeOf("-bad.minekube.net", "minekube.net", undefined)).toBeUndefined();
    expect(Instances.routeOf("ok.-bad.minekube.net", "minekube.net", undefined)).toBeUndefined();
    expect(Instances.routeOf("evilminekube.net", "minekube.net", undefined)).toBeUndefined();
    expect(Instances.routeOf("a..minekube.net", "minekube.net", "dev")).toEqual({ network: "dev" });
  });
});

test("claim codes avoid look-alike characters", () => {
  for (let n = 0; n < 200; n++) expect(Instances.newCode()).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
});

describe("codesDue", () => {
  const code = (id: string, expiresAt: number) => ({ id, code: String.toUpperCase(id), expiresAt });

  test("expired codes are due and the alarm wakes for the earliest one left", () => {
    expect(Instances.codesDue([code("a", 100), code("b", 300), code("c", 200)], 150)).toEqual({ due: [code("a", 100)], next: 200 });
  });

  test("when the instance that set the alarm left, the alarm still wakes for the others", () => {
    expect(Instances.codesDue([code("b", 300)], 100)).toEqual({ due: [], next: 300 });
  });

  test("nothing waiting, nothing to wake for", () => {
    expect(Instances.codesDue([], 100)).toEqual({ due: [], next: undefined });
  });
});
