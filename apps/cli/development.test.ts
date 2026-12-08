import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, FileSystem, Option, Path, String } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { save } from "@minekube/alchemy/Account";
import { developmentEnvironment, developmentOf, motdOf, noProfiler, offlineUuid, productionEnvironment, projectMotd } from "./development.ts";

const alex = { id: "36532b5e-c442-4dbb-a24c-c7e55d0f979a", name: "Alex" };
const api = "http://localhost:4776";
/** A server in offline mode that listens on this machine only, as `mk server`'s private dev server. */
const local = { onlineMode: false, host: "127.0.0.1" };
/** A server in online mode, as a public dev server. */
const published = { onlineMode: true, host: "127.0.0.1" };

/** `effect` with a Minekube home of its own, and `environment` as mk's own. */
const withHome = <A, E>(environment: Record<string, string>, effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    return yield* effect.pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point; the home is the one it made above.
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home, ...environment }))),
    );
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

describe("a development instance's environment", () => {
  test("an offline-mode server knows a name by the UUID Minecraft gives it", () => {
    expect(offlineUuid("Notch")).toBe("b50ad385-829d-3141-a216-7e7d7539ba7f");
  });

  test("without a session it is a development instance that makes nobody an operator", () =>
    withHome({}, Effect.map(developmentEnvironment(api, local), (environment) => {
      expect(environment).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "", ...noProfiler });
    })));

  test("the account mk is logged in as becomes an operator, by the UUID it has on that server", () =>
    withHome({},
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now + 60_000, refresh: "mkr", expiresAt: now + 86400_000 });
        const online = yield* developmentEnvironment(api, published);
        const offline = yield* developmentEnvironment(api, local);
        // Another API's session is not this one's.
        const elsewhere = yield* developmentEnvironment("http://localhost:4876", published);
        expect(online).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: alex.id, ...noProfiler });
        expect(offline).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: offlineUuid("Alex"), ...noProfiler });
        expect(elsewhere).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "", ...noProfiler });
      })));

  test("an offline-mode server others reach makes nobody an operator: anyone could take the name", () =>
    withHome({},
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now + 60_000, refresh: "mkr", expiresAt: now + 86400_000 });
        const everywhere = yield* developmentEnvironment(api, { onlineMode: false, host: "" });
        const lan = yield* developmentEnvironment(api, { onlineMode: false, host: "192.168.1.20" });
        const loopback = yield* developmentEnvironment(api, { onlineMode: false, host: "localhost" });
        expect(everywhere).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "", ...noProfiler });
        expect(lan).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "", ...noProfiler });
        expect(loopback).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: offlineUuid("Alex"), ...noProfiler });
      })));

  test("an ended session makes nobody an operator", () =>
    withHome({},
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now - 60_000, refresh: "mkr", expiresAt: now - 1 });
        const environment = yield* developmentEnvironment(api, published);
        expect(environment).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "", ...noProfiler });
      })));

  test("MINEKUBE_DEV=0 runs the server as production does", () =>
    withHome({ MINEKUBE_DEV: "0" },
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now + 60_000, refresh: "mkr", expiresAt: now + 86400_000 });
        const environment = yield* developmentEnvironment(api, published);
        expect(environment).toEqual(productionEnvironment);
      })));
});

describe("what mk dev asks of its instances", () => {
  test("a MOTD of the project and its branch that server.properties keeps on one line", () => {
    expect(motdOf({ project: "hub", branch: Option.some("login") })).toBe("hub · login");
    expect(motdOf({ project: "hub", branch: Option.none() })).toBe("hub");
    expect(motdOf({ project: "my\\game\n", branch: Option.some("a\rb") })).toBe("mygame · ab");
    expect(motdOf({ project: String.repeat("p", 200), branch: Option.some("main") })).toHaveLength(128);
    // 127 units and an emoji of two: the emoji goes whole, not half.
    expect(motdOf({ project: `${String.repeat("p", 127)}\u{1F600}`, branch: Option.none() })).toBe(String.repeat("p", 127));
    expect(motdOf({ project: `${String.repeat("p", 126)}\u{1F600}x`, branch: Option.none() })).toBe(`${String.repeat("p", 126)}\u{1F600}`);
  });

  test("the project's MOTD outside git: no branch", () =>
    withHome({},
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "development-" });
        const motd = yield* projectMotd({ project: "hub", root });
        expect(motd).toBe("hub");
      }).pipe(Effect.scoped)));

  test("the developer as operator while the session lasts, a console, and the login server when asked", () =>
    withHome({},
      Effect.gen(function* () {
        const without = yield* developmentOf({ api, loginServer: false });
        expect(without).toEqual(Option.some({ console: true }));
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now + 60_000, refresh: "mkr", expiresAt: now + 86400_000 });
        const asked = yield* developmentOf({ api, loginServer: true });
        expect(asked).toEqual(Option.some({ operators: [alex], console: true, loginServer: true }));
      })));

  test("nothing with MINEKUBE_DEV=0: the instances run as production does", () =>
    withHome({ MINEKUBE_DEV: "0" }, Effect.map(developmentOf({ api, loginServer: true }), (asked) => {
      expect(asked).toEqual(Option.none());
    })));
});
