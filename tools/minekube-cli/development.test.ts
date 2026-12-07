import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, FileSystem, Path } from "effect";
import { save } from "./account.ts";
import { developmentEnvironment, offlineUuid, productionEnvironment } from "./development.ts";

const alex = { id: "36532b5e-c442-4dbb-a24c-c7e55d0f979a", name: "Alex" };
const api = "http://localhost:4776";
/** A server in offline mode that listens on this machine only, as `mk server`'s private dev server. */
const local = { onlineMode: false, host: "127.0.0.1" };
/** A server in online mode, as a public dev server. */
const published = { onlineMode: true, host: "127.0.0.1" };

/** `effect` with a Minekube home of its own, and `environment` as mk's own. */
const withHome = <A, E>(environment: Record<string, string>, effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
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
      expect(environment).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" });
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
        expect(online).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: alex.id });
        expect(offline).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: offlineUuid("Alex") });
        expect(elsewhere).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" });
      })));

  test("an offline-mode server others reach makes nobody an operator: anyone could take the name", () =>
    withHome({},
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now + 60_000, refresh: "mkr", expiresAt: now + 86400_000 });
        const everywhere = yield* developmentEnvironment(api, { onlineMode: false, host: "" });
        const lan = yield* developmentEnvironment(api, { onlineMode: false, host: "192.168.1.20" });
        const loopback = yield* developmentEnvironment(api, { onlineMode: false, host: "localhost" });
        expect(everywhere).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" });
        expect(lan).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" });
        expect(loopback).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: offlineUuid("Alex") });
      })));

  test("an ended session makes nobody an operator", () =>
    withHome({},
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* save(api, { account: alex, access: "mka", accessExpiresAt: now - 60_000, refresh: "mkr", expiresAt: now - 1 });
        const environment = yield* developmentEnvironment(api, published);
        expect(environment).toEqual({ MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: "" });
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
