/**
 * `minekube()`, the Minekube Vite plugin, in a project's `vite.config.ts`:
 *
 * ```ts
 * import { minekube } from "@minekube/vite";
 * import { defineConfig } from "vite";
 *
 * export default defineConfig({
 *   plugins: [
 *     minekube({
 *       bundles: { arena: { platform: "paper", entry: "src/game.ts" } },
 *       targets: { prod: { network: "play", selector: "*" } },
 *     }),
 *   ],
 * });
 * ```
 *
 * `vite build` (or `mk build`) builds each bundle into `dist/` with `minekube.json`; `vite dev` (or `mk dev`) installs
 * each on the dev servers on every save; `mk deploy` uploads `dist/` to a target's network.
 */
import { issuerOf } from "@minekube/network/Registry";
import { Config, Effect, Fiber } from "effect";
import { dual } from "effect/Function";
import type { Plugin } from "vite";
import { decodeConfig, type Options, registryOf } from "./Config.ts";
import { type Api, buildApp, buildConfig, develop, entries, fork, modeOf, pluginName, projectRoot, run } from "./core.ts";
import { devServers } from "./Install.ts";

export type { Options } from "./Config.ts";

/** The Minekube plugin: checks `options` (each problem named by its field) and builds and installs the bundles they name. */
export const minekube = (options: Options): Plugin[] => {
  // Checked when Vite loads the configuration, so a mistake stops `vite` before anything is built.
  const config = Effect.runSync(decodeConfig(options));
  const api: Api = { config };
  return [
    {
      name: pluginName,
      api,
      // `vite dev` builds through the core's own watching builder, so only a build gets the bundles' environments.
      config: (user, { command, mode }) => (command === "build" ? buildConfig({ config, root: projectRoot(user.root), mode: modeOf(mode) }) : {}),
      buildApp: (builder) => run(Effect.asVoid(buildApp(builder, config))),
      configureServer: (server) => {
        const fiber = fork(Effect.flatMap(devServers, (servers) => develop({
          root: server.config.root,
          configFile: server.config.configFile,
          servers,
        })));
        server.httpServer?.once("close", () => Effect.runFork(Fiber.interrupt(fiber)));
      },
    },
    entries(config.bundles),
  ];
};

/**
 * The issuer of `network`'s instance tokens at the registry the project uses: MINEKUBE_REGISTRY, else `registry` in
 * `options`, else the local one, as `mk deploy` picks it. A backend of the project trusts it to know which server
 * calls (`Instance.token` in a bundle), such as a Worker in the same `vite.config.ts`:
 *
 * ```ts
 * cloudflare({ config: { vars: { ISSUER: issuer(project, "play") } } })
 * ```
 */
export const issuer: {
  (network: string): (options: Options) => string;
  (options: Options, network: string): string;
} = dual(2, (options: Options, network: string) =>
  Effect.runSync(Effect.gen(function* () {
    const config = yield* decodeConfig(options);
    const override = yield* Config.option(Config.String("MINEKUBE_REGISTRY"));
    const registry = yield* registryOf(config, override);
    return issuerOf(new URL(registry).origin, network);
  })));
