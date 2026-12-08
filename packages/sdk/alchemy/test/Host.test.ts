/**
 * Types from the host and the platform constrain what a stack declares: what the types can tell is a compile error,
 * the rest fails the plan with the host's reason, before any call of the API.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import * as Minekube from "../src/index.ts";
import FixtureMinestom from "./projects/minestom/src/game.ts";
import FixturePaper from "./projects/paper/src/game.ts";
import { TinyHost } from "./TinyHost.ts";

type Run = typeof TinyHost.run.Type;

describe("a host's schema", () => {
  test("makes the API's spec from what a server runs on it", () => {
    expect(TinyHost.spec({ platform: "paper", version: "26.3", memoryMiB: 1024 })).toEqual({ platform: "paper", version: "26.3", resources: { memoryMiB: 1024 } });
  });

  test("refuses what its checks do not allow", () =>
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a test is an entry point.
    Effect.runPromise(Effect.gen(function* () {
      const decoded = yield* Effect.exit(Schema.decodeEffect(TinyHost.run)({ platform: "paper", version: "26.3", memoryMiB: 4096 }));
      expect(Exit.isFailure(decoded)).toBe(true);
    })));

  test("does not compile another platform or version", () => {
    // @ts-expect-error The tiny host runs Paper only.
    const minestom: Run = { platform: "minestom", version: "26.3", memoryMiB: 1024 };
    // @ts-expect-error The tiny host runs Paper 26.3 only.
    const older: Run = { platform: "paper", version: "1.21.4", memoryMiB: 1024 };
    expect([minestom, older]).toHaveLength(2);
  });

  test("gives only the platforms it runs", () => {
    const paper = Minekube.Host.paper(TinyHost);
    // @ts-expect-error The tiny host runs no Minestom.
    const minestom = Minekube.Host.minestom(TinyHost);
    expect([paper, minestom]).toHaveLength(2);
  });
});

describe("a server", () => {
  test("takes what its host's contract types, and memory without a host", () => {
    const declare = Effect.gen(function* () {
      const paper = yield* Minekube.Host.paper(TinyHost);
      yield* Minekube.Server("Hosted", { platform: paper, network: "play", name: "hosted", host: TinyHost, run: { memoryMiB: 1024 } });
      // @ts-expect-error A host's server takes the host's `run`, not memory beside it.
      yield* Minekube.Server("Plain", { platform: paper, network: "play", name: "plain", host: TinyHost, memoryMiB: 1024 });
    });
    // Declared only, never run: what this test checks is what compiles.
    expect(Effect.isEffect(declare)).toBe(true);
  });
});

describe("a deployment", () => {
  test("takes bundles for its platform only, and runs on servers of that platform only", () => {
    const declare = Effect.gen(function* () {
      const paper = yield* Minekube.Paper("Paper", { version: "26.3" });
      const minestom = yield* Minekube.Minestom("Minestom", { version: "2026.12.07a-26.3" });
      const lobby = yield* Minekube.Server("Lobby", { platform: paper, network: "play", name: "lobby", memoryMiB: 1024 });
      const arena = yield* Minekube.Server("Arena", { platform: minestom, network: "play", name: "arena", memoryMiB: 1024 });
      const game = yield* FixturePaper;
      const duels = yield* FixtureMinestom;
      yield* Minekube.Deployment("Lobby", { bundles: [game], network: "play", on: [lobby] });
      yield* Minekube.Deployment("Arena", { bundles: [duels], network: "play", on: [arena] });
      yield* Minekube.Deployment("Selected", { bundles: [game], network: "play", on: "minekube.com/instance=lobby" });
      // @ts-expect-error A Paper bundle does not run on a Minestom server.
      yield* Minekube.Deployment("Wrong", { bundles: [game], network: "play", on: [arena] });
      // @ts-expect-error A Minestom bundle does not run on a Paper server.
      yield* Minekube.Deployment("Elsewhere", { bundles: [duels], network: "play", on: [lobby] });
      // @ts-expect-error Bundles of two platforms do not run on one server.
      yield* Minekube.Deployment("Mixed", { bundles: [game, duels], network: "play", on: [lobby] });
    });
    // Declared only, never run: what this test checks is what compiles.
    expect(Effect.isEffect(declare)).toBe(true);
  });
});

describe("a bundle class", () => {
  test("names no network, server or resource: only its module, its name and its program", () => {
    expect(Effect.isEffect(FixturePaper)).toBe(true);
    expect(Effect.isEffect(FixtureMinestom)).toBe(true);
  });
});

describe("a runtime", () => {
  test("runs bundles built against its SDK or an older one of the same line", () => {
    expect(Minekube.compatible("0.1.0", "0.1.4")).toBe(true);
    expect(Minekube.compatible("1.2.0", "1.5.0")).toBe(true);
    expect(Minekube.compatible(undefined, "0.1.0")).toBe(true);
  });

  test("refuses bundles built against a newer SDK or another line", () => {
    expect(Minekube.compatible("0.2.0", "0.1.9")).toBe(false);
    expect(Minekube.compatible("1.6.0", "1.5.0")).toBe(false);
    expect(Minekube.compatible("1.0.0", "2.0.0")).toBe(false);
  });
});
