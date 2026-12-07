import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, ConfigProvider, Effect, FileSystem, Layer, Option, type Scope, String } from "effect";
import { FetchHttpClient } from "effect/http";
import { SecureRandom, Signature } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { devServerPlatform } from "./dev.ts";
import { tokenFile } from "./operator.ts";
import { asDeployed, localPort, logged, NotLocalApi, writeServerProperties } from "./server.ts";

/** What the tests run on: Bun's services, the crypto of the token files, fetch. */
const services = Layer.mergeAll(BunServices.layer, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)), FetchHttpClient.layer);

/** Runs `effect` in a fresh Minekube home, with `environment` as mk's configuration. */
const inHome = <A, E>(effect: (home: string) => Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>, environment: Record<string, string> = {}) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point, with mk's configuration of its own.
    return yield* effect(home).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home, ...environment }))));
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
    Effect.provide(services),
  ));

describe("the dev server's server.properties", () => {
  test("holds its RCON password readable by its owner only, on this machine only, also once an older file was open to all", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${home}/server.properties`;
        const options = { port: 26069, rconPort: 26075, motd: "dev" };
        yield* writeServerProperties(home, options);
        const first = yield* fs.readFileString(file);
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
        expect(first).toContain("enable-rcon=true\n");
        expect(first).toContain("rcon.port=26075\n");
        expect(first).toContain("server-ip=127.0.0.1\n");
        expect(first).toContain("accepts-transfers=true\n");
        const password = /^rcon\.password=(.+)$/mu.exec(first)?.[1] ?? "";
        expect(password.length).toBeGreaterThan(30);
        // An older mk wrote it open to all, and without transfers: the next start keeps its password, makes it the
        // owner's alone, and lets players come by Minecraft's transfer, as the hub sends them.
        yield* fs.chmod(file, 0o644);
        yield* fs.writeFileString(file, String.replace("accepts-transfers=true\n", "")(first));
        yield* writeServerProperties(home, { ...options, port: 26169, rconPort: 26175 });
        const again = yield* fs.readFileString(file);
        expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
        expect(again).toContain(`rcon.password=${password}\n`);
        expect(again).toContain("server-port=26169\n");
        expect(again).toContain("accepts-transfers=true\n");
      })
    ));
});

describe("a dev server as deployed", () => {
  test("knows the local API of a dev slot by its port, on this machine only", () => {
    expect(localPort("http://localhost:4776")).toEqual(Option.some(4776));
    expect(localPort("http://127.0.0.1:4976")).toEqual(Option.some(4976));
    expect(localPort("http://localhost:4777")).toEqual(Option.none());
    expect(localPort("https://api.minekube.com")).toEqual(Option.none());
    expect(localPort("http://example.com:4776")).toEqual(Option.none());
    expect(localPort("not a url")).toEqual(Option.none());
  });

  test("is the login server of the local API only", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const refused = yield* asDeployed(home, { join: Option.none(), api: "https://api.minekube.com", loginServer: true }).pipe(Effect.flip);
        expect(refused).toBeInstanceOf(NotLocalApi);
        expect(refused.message).toContain("https://api.minekube.com");
      })
    ));

  test("gives a server that is no login server empty login variables, so none come through from mk's environment", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const deployed = yield* asDeployed(home, { join: Option.none(), api: "https://api.minekube.com", loginServer: false });
        expect(deployed.env).toEqual({ MINEKUBE_API: "", MINEKUBE_LOGIN_TOKEN: "" });
        expect(deployed.joinAt("localhost:25565")).toBe("localhost:25565");
      })
    ));

  test("keeps the login token file while its scope is open, and removes it when the scope closes", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${home}/server/login.token`;
        yield* Effect.scoped(Effect.gen(function* () {
          yield* tokenFile("login", file, "http://localhost:4776");
          const kept = yield* fs.readFileString(file);
          expect(String.split(kept, ".")).toHaveLength(3);
        }));
        const left = yield* fs.exists(file);
        expect(left).toBe(false);
      })
    ));

  test("keeps all of a server's output in its log, up to the last line before it exits", () =>
    inHome((home) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const log = `${home}/latest.log`;
        const lines = Array.join(Array.makeBy(2000, (index) => `line ${index}`), "\n");
        const code = yield* logged({ command: ChildProcess.make("sh", ["-c", `printf '%s\\n' "$LINES"; echo last`], { env: { LINES: lines }, extendEnv: true }), log });
        expect(code).toBe(ChildProcessSpawner.ExitCode(0));
        const text = yield* fs.readFileString(log);
        expect(String.endsWith("line 1999\nlast\n")(text)).toBe(true);
      })
    ));
});

describe("mk dev's dev server", () => {
  const none = { server: Option.none<string>(), minestom: Option.none<string>(), proxy: Option.none<string>() };
  const paper = { bundles: { game: { platform: "paper" as const, entry: "src/game.ts" } } };
  const minestom = { bundles: { game: { platform: "minestom" as const, entry: "src/game.ts" } } };
  const proxy = { bundles: { proxy: { platform: "velocity" as const, entry: "proxy/proxy.ts" } } };

  test("is the platform mk server picks for the project's game, Paper once the EULA is accepted", () => {
    expect(devServerPlatform({ config: minestom, targets: none, eula: false })).toEqual(Option.some("minestom"));
    expect(devServerPlatform({ config: paper, targets: none, eula: true })).toEqual(Option.some("paper"));
    expect(devServerPlatform({ config: paper, targets: none, eula: false })).toEqual(Option.none());
  });

  test("is none for a project without game bundles, or when --server or --minestom names another server", () => {
    expect(devServerPlatform({ config: proxy, targets: none, eula: true })).toEqual(Option.none());
    expect(devServerPlatform({ config: minestom, targets: { ...none, minestom: Option.some("elsewhere") }, eula: true })).toEqual(Option.none());
    expect(devServerPlatform({ config: paper, targets: { ...none, server: Option.some("elsewhere") }, eula: true })).toEqual(Option.none());
    expect(devServerPlatform({ config: minestom, targets: { ...none, server: Option.some("elsewhere") }, eula: true })).toEqual(Option.some("minestom"));
  });
});
