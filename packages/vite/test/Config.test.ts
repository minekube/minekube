import { describe, expect, it } from "bun:test";
import { Array, ConfigProvider, Effect, Option, Record } from "effect";
import {
  type Config,
  decodeConfig,
  describeRelease,
  environmentName,
  apiOf,
  apiSelector,
  devInstances,
  fixedInstances,
  releaseOf,
  supportedForDeploy,
  supportedForDev,
  supportedTarget,
  target,
} from "../src/Config.ts";
import { issuer } from "../src/index.ts";

/** What `minekube()` says about `options`: "valid", or its message. */
const problems = (options: unknown) => Effect.match(decodeConfig(options), { onFailure: (error) => error.message, onSuccess: () => "valid" });

const check = <E>(effect: Effect.Effect<void, E>) => Effect.runPromise(effect);

const arena = { platform: "paper", entry: "src/game.ts" } as const;
const paper = { version: "26.3" } as const;

describe("the configuration", () => {
  it("takes bundles, targets, an API, dev and network as the docs show them", () =>
    check(Effect.gen(function* () {
      const config = yield* decodeConfig({
        bundles: { arena, lobby: { platform: "velocity", entry: "proxy/velocity.ts" }, bot: { platform: "client", entry: "client/bot.ts" } },
        paper: { version: "1.21.8", build: 60 },
        velocity: { version: "3.4.0-SNAPSHOT" },
        targets: {
          canary: { network: "play", selector: "channel=canary" },
          prod: { network: "play", selector: "*", hostnames: ["arena"], domains: ["arena.example.com"] },
        },
        api: "https://api.example.com",
        dev: { join: "my-net", name: "feature-x" },
        network: { routes: { "": "role=proxy", arena: "game=arena" } },
      });
      expect(Record.keys(config.bundles)).toEqual(["arena", "lobby", "bot"]);
      expect(config.targets?.prod?.hostnames).toEqual(["arena"]);
      expect(config.dev?.join).toBe("my-net");
      expect(releaseOf(config, "paper")).toEqual({ version: "1.21.8", build: 60 });
      expect(releaseOf(config, "client")).toBeUndefined();
    }).pipe(Effect.orDie)));

  it("needs a bundle: nothing is built by convention", () =>
    check(Effect.gen(function* () {
      const said101 = yield* problems({});
      expect(said101).toBe("minekube() in vite.config.ts: bundles: Missing key");
      const said102 = yield* problems({ bundles: {} });
      expect(said102).toContain("bundles: Name at least one bundle");
    })));

  it("needs the version of each platform the bundles run on, as PaperMC names it", () =>
    check(Effect.gen(function* () {
      const missing = yield* problems({ bundles: { arena, lobby: { platform: "velocity", entry: "proxy/velocity.ts" } }, paper });
      expect(missing).toBe("minekube() in vite.config.ts: lobby runs on Velocity: name the version the project is built for, such as velocity: { version: \"4.3.1\" }");
      const invalid = yield* problems({ bundles: { arena }, paper: { version: "latest", build: 0 } });
      expect(invalid).toContain("paper.version: Expected a string matching");
      expect(invalid).toContain("paper.build: Expected a value greater than 0");
      const clientOnly = yield* problems({ bundles: { bot: { platform: "client", entry: "client/bot.ts" } } });
      expect(clientOnly).toBe("valid");
      for (const version of ["26.3", "1.21.11-rc3", "26.3-rc-3", "4.3.1", "3.4.0-SNAPSHOT"]) {
        const said = yield* problems({ bundles: { arena }, paper: { version } });
        expect(said).toBe("valid");
      }
    })));

  it("names Minestom by its release on Maven Central, which has no builds and runs no plugins", () =>
    check(Effect.gen(function* () {
      const flat = { platform: "minestom", entry: "minestom/game.ts" } as const;
      const missing = yield* problems({ bundles: { flat } });
      expect(missing).toBe("minekube() in vite.config.ts: flat runs on Minestom: name the version the project is built for, such as minestom: { version: \"2026.12.07a-26.3\" }");
      const config = yield* Effect.orDie(decodeConfig({ bundles: { flat }, minestom: { version: "2026.12.05a-26.2" } }));
      expect(releaseOf(config, "minestom")).toEqual({ version: "2026.12.05a-26.2" });
      const built = yield* problems({ bundles: { flat }, minestom: { version: "2026.12.05a-26.2", build: 3 } });
      expect(built).toContain("minestom.build: a Minestom release has no builds");
      const plugins = yield* problems({ bundles: { flat }, minestom: { version: "2026.12.05a-26.2", plugins: ["net.luckperms:api:5.5"] } });
      expect(plugins).toContain("minestom.plugins: a Minestom server runs no plugins");
    })));

  it("takes the APIs of other plugins as Maven artifacts, and nothing that leaves its folder", () =>
    check(Effect.gen(function* () {
      const plugins = ["net.luckperms:api:5.5", { maven: "me.clip:placeholderapi:2.11.6", repository: "https://repo.extendedclip.com/releases" }];
      const config = yield* Effect.orDie(decodeConfig({ bundles: { arena }, paper: { version: "26.3", plugins } }));
      expect(releaseOf(config, "paper")).toEqual({ version: "26.3", plugins });
      expect(describeRelease({ version: "26.3", build: 273, plugins })).toBe("26.3 build 273 with net.luckperms:api:5.5, me.clip:placeholderapi:2.11.6");
      for (const plugin of ["LuckPerms", "net.luckperms:api", "..:api:5.5", "net.luckperms:api:../5.5", { maven: "net.luckperms:api:5.5", repository: "file:///etc" }]) {
        const said = yield* problems({ bundles: { arena }, paper: { version: "26.3", plugins: [plugin] } });
        expect(said).toContain("paper.plugins.0");
      }
    })));

  it("needs a selector, and \"*\" for every server", () =>
    check(Effect.gen(function* () {
      const said103 = yield* problems({ bundles: { arena }, paper, targets: { prod: { network: "play" } } });
      expect(said103).toContain("targets.prod.selector: Missing key");
      const said104 = yield* problems({ bundles: { arena }, paper, targets: { prod: { network: "play", selector: "" } } });
      expect(said104).toContain("targets.prod.selector: Name the servers");
      const said105 = yield* problems({ bundles: { arena }, paper, targets: { prod: { network: "play", selector: "channel in (" } } });
      expect(said105).toContain("targets.prod.selector: \"channel in (\" is no label selector");
      const said112 = yield* problems({ bundles: { arena }, paper, targets: { prod: { network: "play", selector: "*" } } });
      expect(said112).toBe("valid");
    })));

  it("lets a target name the bundles it deploys: ones the project builds for servers, each once", () =>
    check(Effect.gen(function* () {
      const bundles = { lobby: arena, arena, proxy: { platform: "velocity", entry: "proxy/proxy.ts" }, bot: { platform: "client", entry: "bot.ts" } } as const;
      const at = (chosen: unknown) => problems({ bundles, paper, velocity: { version: "3.5.0" }, targets: { arena: { network: "play", selector: "game=arena", bundles: chosen } } });
      const valid = yield* at(["arena", "proxy"]);
      expect(valid).toBe("valid");
      const none = yield* at([]);
      expect(none).toContain("targets.arena.bundles: names no bundle; leave it out to deploy every bundle that runs on servers");
      const unknown = yield* at(["arenna"]);
      expect(unknown).toContain("targets.arena.bundles: arenna is no bundle of the project; it has lobby, arena, proxy");
      const client = yield* at(["bot"]);
      expect(client).toContain("targets.arena.bundles: bot runs in clients, not on a network's servers");
      const twice = yield* at(["arena", "arena"]);
      expect(twice).toContain("targets.arena.bundles: names arena twice");
    })));

  it("names every problem by its field, unknown keys included", () =>
    check(Effect.gen(function* () {
      const said106 = yield* problems({ bundles: { arena: { platform: "papr", entry: "" } }, targets: { prod: { network: "play", selecter: "*" } } });
      expect(said106).toBe(
        Array.join([
          "minekube() in vite.config.ts: bundles.arena.platform: Expected \"paper\" | \"minestom\" | \"velocity\" | \"client\"",
          "bundles.arena.entry: Expected a value with a length of at least 1",
          "targets.prod.selecter: Expected no excess property",
          "targets.prod.selector: Missing key",
        ], "\n"),
      );
      const said107 = yield* problems({ bundles: { arena }, paper, api: "api.example.com", network: { routes: { "Arena!": "*" } } });
      expect(said107).toBe(
        Array.join([
          "minekube() in vite.config.ts: api: \"api.example.com\" is no API URL; write it as https://api.example.com, or local for mk api",
          "network.routes: Arena! is no hostname label: lowercase letters, digits and -, or \"\" for the network's own address",
        ], "\n"),
      );
    })));

  it("refuses names a server, Vite or the API could not take", () =>
    check(Effect.gen(function* () {
      const said108 = yield* problems({ bundles: { "My Game": arena } });
      expect(said108).toContain("My Game is no bundle name");
      const said110 = yield* problems({ bundles: { "a-b": arena, a_b: arena } });
      expect(said110).toContain("a-b and a_b would share the Vite environment minekube_a_b");
      const said111 = yield* problems({ bundles: { arena }, paper, targets: { Prod: { network: "play", selector: "*" } } });
      expect(said111).toContain("Prod is no target name");
    })));

  it("names a network's token issuer at the project's API, for a backend beside the bundles", () => {
    // MINEKUBE_API goes first, as for mk; the tests run without it.
    const local = Effect.runSync(apiOf({ bundles: { arena }, paper }, Option.none()));
    expect(issuer({ bundles: { arena }, paper }, { network: "play", mode: "development" })).toBe(`${local}/n/play`);
    expect(issuer({ bundles: { arena }, paper, api: "https://api.example.com/some/path" }, { network: "play", mode: "production" })).toBe("https://api.example.com/n/play");
    expect(issuer({ network: "play", mode: "production" })({ bundles: { arena }, paper, api: "http://localhost:4790" })).toBe("http://localhost:4790/n/play");
    expect(issuer({ bundles: { arena }, paper, api: "http://127.0.0.1:4790" }, { network: "play", mode: "staging" })).toBe("http://127.0.0.1:4790/n/play");
    // In development, the API the dev servers join, as mk dev ensures them: the local one without dev.join.
    expect(issuer({ bundles: { arena }, paper, api: "https://api.example.com" }, { network: "play", mode: "development" })).toBe(`${local}/n/play`);
    expect(issuer({ bundles: { arena }, paper, api: "https://api.example.com", dev: { join: "play" } }, { network: "play", mode: "development" })).toBe("https://api.example.com/n/play");
  });

  it("names no issuer it would only guess: the local API outside development, or one over plain HTTP elsewhere", () => {
    // A Worker built for production that trusted the local API would refuse every server; one that trusted an
    // API over plain HTTP would take keys anyone on the way could swap.
    expect(() => issuer({ bundles: { arena }, paper }, { network: "play", mode: "production" })).toThrow("no Minekube API for production");
    expect(() => issuer({ bundles: { arena }, paper, api: "http://api.example.com", dev: { join: "play" } }, { network: "play", mode: "development" })).toThrow("over https");
  });

  it("names each bundle's Vite environment apart from Vite's own and other plugins'", () => {
    expect(environmentName("lobby-proxy")).toBe("minekube_lobby_proxy");
    expect(environmentName("client")).toBe("minekube_client");
  });
});

describe("what is planned", () => {
  const refused = <E extends { readonly message: string }>(effect: Effect.Effect<unknown, E>) => Effect.match(effect, { onFailure: (error) => error.message, onSuccess: () => "supported" });
  const config = (options: unknown) => Effect.orDie(decodeConfig(options));

  it("is refused where it would be used, not ignored", () =>
    check(Effect.gen(function* () {
      const planned = yield* config({ bundles: { arena }, paper, dev: { name: "feature-x" }, network: { routes: { "": "role=proxy" } } });
      const said1 = yield* refused(supportedForDev(planned));
      expect(said1).toBe("dev.name in vite.config.ts is not yet supported: planned, not built. Remove it to develop.");
      const said2 = yield* refused(supportedForDeploy(planned));
      expect(said2).toBe("network.routes in vite.config.ts is not yet supported: planned, not built. Remove it to deploy.");
      const said3 = yield* refused(supportedTarget({ name: "prod", network: "play", selector: "*", hostnames: ["arena"], domains: ["arena.example.com"] }));
      expect(said3).toBe(
        "targets.prod.hostnames and targets.prod.domains in vite.config.ts are not yet supported: planned, not built. Remove them to deploy to prod.",
      );
      const built = yield* config({ bundles: { arena }, paper, dev: { join: "my-net" } });
      const said4 = yield* refused(supportedForDev(built));
      expect(said4).toBe("supported");
      const said5 = yield* refused(supportedForDeploy(built));
      expect(said5).toBe("supported");
    })));
});

describe("the Minekube API", () => {
  const config = (api?: string): Config => ({ bundles: { arena }, paper, ...(api === undefined ? {} : { api }) });

  const api = (config: Config, override: Option.Option<string>, env: { readonly [name: string]: string } = {}) =>
    Effect.runSync(apiOf(config, override).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))));

  it("is the local one unless the project, MINEKUBE_API or --api names another", () => {
    expect(api(config(), Option.none())).toBe("http://localhost:4776");
    expect(api(config(), Option.none(), { MINEKUBE_DEV_SLOT: "2" })).toBe("http://localhost:4976");
    expect(api(config("https://api.example.com"), Option.none())).toBe("https://api.example.com");
    expect(api(config("https://api.example.com"), Option.some("http://localhost:4800"))).toBe("http://localhost:4800");
  });
});

describe("targets", () => {
  const targets = { canary: { network: "play", selector: "channel=canary" }, prod: { network: "play", selector: "*" } };
  const resolve = (all: Config["targets"], name?: string) =>
    Effect.match(target(all, Option.fromUndefinedOr(name)), { onFailure: (error) => error.message, onSuccess: (found) => found });

  it("are found by name, or the only one without", () =>
    check(Effect.gen(function* () {
      const said6 = yield* resolve(targets, "canary");
      expect(said6).toEqual({ name: "canary", network: "play", selector: "channel=canary" });
      const said7 = yield* resolve({ prod: targets.prod });
      expect(said7).toEqual({ name: "prod", network: "play", selector: "*" });
    })));

  it("say which there are when none or several fit", () =>
    check(Effect.gen(function* () {
      const said8 = yield* resolve(targets);
      expect(said8).toBe("vite.config.ts has the targets canary, prod: name one");
      const said9 = yield* resolve(targets, "staging");
      expect(said9).toBe("There is no target staging; vite.config.ts has canary, prod");
      const said10 = yield* resolve(undefined);
      expect(said10).toContain("vite.config.ts names no target to deploy to");
    })));

  it("give the API every server as the empty selector", () => {
    expect(apiSelector("*")).toBe("");
    expect(apiSelector("channel=canary")).toBe("channel=canary");
  });
});

describe("fixed instances", () => {
  const lobby = { platform: "paper", resources: { memoryMiB: 2048 }, labels: { "minekube.com/entry": "true", role: "lobby" } } as const;

  it("are asked for stopped, on the project's platform version unless they name their own", () =>
    check(Effect.gen(function* () {
      const config = yield* decodeConfig({
        bundles: { arena },
        paper,
        instances: { lobby, smp: { platform: "paper", version: "1.21.8", resources: { memoryMiB: 4096 }, volumes: { "/data": { name: "world", sizeMiB: 10240 } }, wake: "manual" } },
      });
      expect(fixedInstances(config)).toEqual([
        { name: "lobby", request: { spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 2048 } }, labels: lobby.labels, initially: "Stopped" } },
        {
          name: "smp",
          request: {
            spec: { platform: "paper", version: "1.21.8", resources: { memoryMiB: 4096 }, volumes: { "/data": { name: "world", sizeMiB: 10240 } } },
            initially: "Stopped",
            wake: "manual",
          },
        },
      ]);
    })));

  it("say what is wrong with each, by its name", () =>
    check(Effect.gen(function* () {
      const noVersion = yield* problems({ bundles: { arena }, instances: { lobby } });
      expect(noVersion).toContain('instances.lobby runs on Paper: name its version, such as version: "26.3"');
      const badName = yield* problems({ bundles: { arena }, paper, instances: { Lobby: lobby } });
      expect(badName).toContain("Lobby is no instance name");
      const tooSmall = yield* problems({ bundles: { arena }, paper, instances: { lobby: { ...lobby, resources: { memoryMiB: 16 } } } });
      expect(tooSmall).toContain("instances.lobby.resources.memoryMiB");
      const system = yield* problems({ bundles: { arena }, paper, instances: { lobby: { ...lobby, labels: { "minekube.com/instance": "x" } } } });
      expect(system).toContain("instances.lobby.labels");
    })));

  it("are ensured where the project develops: the network dev.join names at its API, else the local dev network", () =>
    check(Effect.gen(function* () {
      const local = yield* decodeConfig({ bundles: { arena }, paper, instances: { lobby } });
      const joined = yield* decodeConfig({ bundles: { arena }, paper, instances: { lobby }, api: "https://api.example.com", dev: { join: "my-net" } });
      const provider = ConfigProvider.layer(ConfigProvider.fromUnknown({}));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- no environment, so the local API's default port.
      const [here, there] = yield* Effect.provide(Effect.all([devInstances(local), devInstances(joined)], { concurrency: 1 }), provider);
      expect(here).toEqual({ api: "http://localhost:4776", network: "dev" });
      expect(there).toEqual({ api: "https://api.example.com", network: "my-net" });
      // MINEKUBE_API moves the joined network's API, as it moves the API mk server --join joins at.
      const overridden = ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_API: "http://127.0.0.1:9999" }));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- MINEKUBE_API set.
      const [stillHere, elsewhere] = yield* Effect.provide(Effect.all([devInstances(local), devInstances(joined)], { concurrency: 1 }), overridden);
      expect(stillHere).toEqual({ api: "http://localhost:4776", network: "dev" });
      expect(elsewhere).toEqual({ api: "http://127.0.0.1:9999", network: "my-net" });
    })));
});
