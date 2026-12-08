import { describe, expect, test } from "bun:test";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { apex, Hostname, maxRoutes, NetworkRoute, PutRoute } from "@minekube/network/Routes";
import { Array, Effect, Exit, Schema, String } from "effect";
import * as Routes from "../src/Routes.ts";

const selector = (text: string) => Effect.runSync(LabelSelector.parse(text));
const at = (text: string, revision: number): Routes.Stored => ({ selector: selector(text), revision });
const put = (text: string, replace?: "any" | number): PutRoute => ({ selector: selector(text), ...(replace === undefined ? {} : { replace }) });

describe("a hostname", () => {
  test("is one DNS label, or the bare address", () => {
    for (const hostname of [apex, "arena", "a", "bed-wars", "n1", String.repeat("x", 63)]) expect(Schema.is(Hostname)(hostname)).toBe(true);
    for (const hostname of ["", "Arena", "-a", "a-", "a.b", "a b", "_", "@@", String.repeat("x", 64), "a/b"]) expect(Schema.is(Hostname)(hostname)).toBe(false);
  });
});

describe("a route's selector", () => {
  test("is read in its text form, and written back normalized", () => {
    const route = Effect.runSync(Schema.decodeEffect(NetworkRoute)({ hostname: "arena", selector: "mode in (solo,duo),game=arena", revision: 3 }));
    expect(route.selector).toEqual({ matchLabels: { game: "arena" }, matchExpressions: [{ key: "mode", operator: "In", values: ["solo", "duo"] }] });
    expect(Effect.runSync(Schema.encodeEffect(NetworkRoute)(route)).selector).toBe("game=arena,mode in (duo,solo)");
  });

  test("picks something: an empty one would send players to any instance", () => {
    const decode = (body: unknown) => Effect.runSyncExit(Schema.decodeUnknownEffect(PutRoute)(body));
    expect(Exit.isFailure(decode({ selector: "" }))).toBe(true);
    expect(Exit.isFailure(decode({ selector: "game=" }))).toBe(false);
    expect(Exit.isFailure(decode({ selector: "game=arena", replace: "some" }))).toBe(true);
    expect(Exit.map(decode({ selector: "game=arena", replace: 7 }), ({ replace }) => replace)).toEqual(Exit.succeed(7));
    expect(Exit.map(decode({ selector: "game=arena", replace: "any" }), ({ replace }) => replace)).toEqual(Exit.succeed("any"));
  });
});

describe("a request for a route", () => {
  test("creates it where nobody holds the hostname", () => {
    expect(Routes.decide(undefined, 0, put("game=arena"))).toEqual({ _tag: "Write" });
  });

  test("is refused where the hostname is held, also for the same selector, unless replacing was asked for", () => {
    const held = at("game=arena", 5);
    expect(Routes.decide(held, 1, put("game=arena"))).toEqual({ _tag: "Taken", route: held });
    expect(Routes.decide(held, 1, put("game=duels"))).toEqual({ _tag: "Taken", route: held });
  });

  test("replaces a route only at the revision it read: another stack's change is never overwritten", () => {
    const held = at("game=arena", 5);
    expect(Routes.decide(held, 1, put("game=duels", 5))).toEqual({ _tag: "Write" });
    expect(Routes.decide(held, 1, put("game=duels", 4))).toEqual({ _tag: "Changed", route: held });
    expect(Routes.decide(undefined, 0, put("game=duels", 5))).toEqual({ _tag: "Changed", route: undefined });
  });

  test("replaces whatever holds it, on purpose", () => {
    const held = at("game=arena", 5);
    expect(Routes.decide(held, 1, put("game=duels", "any"))).toEqual({ _tag: "Write" });
    expect(Routes.decide(undefined, 0, put("game=duels", "any"))).toEqual({ _tag: "Write" });
  });

  test("changes nothing where the route stands as asked, and keeps its revision", () => {
    const held = at("game=arena,mode=solo", 5);
    expect(Routes.decide(held, 1, put("mode=solo, game=arena", 5))).toEqual({ _tag: "Stands", route: held });
    expect(Routes.decide(held, 1, put("mode=solo,game=arena", "any"))).toEqual({ _tag: "Stands", route: held });
  });

  test("is refused past the most routes a network holds, but a held hostname moves", () => {
    expect(Routes.decide(undefined, maxRoutes, put("game=arena"))).toEqual({ _tag: "Full" });
    expect(Routes.decide(undefined, maxRoutes - 1, put("game=arena"))).toEqual({ _tag: "Write" });
    expect(Routes.decide(at("game=arena", 1), maxRoutes, put("game=duels", 1))).toEqual({ _tag: "Write" });
  });
});

describe("revisions", () => {
  test("grow past the last one and not before the time, so they never repeat after a removal", () => {
    expect(Routes.nextRevision(undefined, 1_000)).toBe(1_000);
    expect(Routes.nextRevision(1_000, 1_000)).toBe(1_001);
    expect(Routes.nextRevision(5_000, 1_000)).toBe(5_001);
  });
});

describe("removing a route", () => {
  test("needs one, and at the revision when that is given", () => {
    const held = at("game=arena", 5);
    expect(Routes.decideRemoval(undefined, undefined)).toEqual({ _tag: "Missing" });
    expect(Routes.decideRemoval(undefined, 5)).toEqual({ _tag: "Missing" });
    expect(Routes.decideRemoval(held, undefined)).toEqual({ _tag: "Remove" });
    expect(Routes.decideRemoval(held, 5)).toEqual({ _tag: "Remove" });
    expect(Routes.decideRemoval(held, 4)).toEqual({ _tag: "Changed", route: held });
  });
});

describe("where players typing an address go", () => {
  const entry = { matchLabels: { "minekube.com/entry": "true" } };

  test("without any route, the bare address leads to the entry and a hostname to the managed instance of that name", () => {
    expect(Routes.selectorFor(undefined, undefined)).toEqual(entry);
    expect(Routes.selectorFor(undefined, "arena")).toEqual({ matchLabels: { "minekube.com/instance": "arena" } });
  });

  test("a route leads where its selector says, over the instance of that name", () => {
    const route = at("game=arena", 1);
    expect(Routes.selectorFor(route, undefined)).toEqual(route.selector);
    expect(Routes.selectorFor(route, "arena")).toEqual(route.selector);
  });
});

describe("the list", () => {
  test("has the bare address first, then the hostnames in order", () => {
    const listed = Routes.listed([
      [Routes.key("duels"), at("game=duels", 3)],
      [Routes.key(apex), at("role=proxy", 1)],
      [Routes.key("arena"), at("game=arena", 2)],
    ]);
    expect(Array.map(listed, (route) => route.hostname)).toEqual([apex, "arena", "duels"]);
    expect(listed[0]).toEqual({ hostname: apex, selector: selector("role=proxy"), revision: 1 });
  });
});
