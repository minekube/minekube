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
import { Effect, Fiber } from "effect";
import type { Plugin } from "vite";
import { decodeConfig, type Options } from "./Config.ts";
import { type Api, buildApp, buildConfig, develop, entries, fork, modeOf, pluginName, projectRoot, run } from "./core.ts";
import { devServersIn, home } from "./Install.ts";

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
        const fiber = fork(Effect.flatMap(home, (root) => develop({
          root: server.config.root,
          configFile: server.config.configFile,
          servers: devServersIn(root),
        })));
        server.httpServer?.once("close", () => Effect.runFork(Fiber.interrupt(fiber)));
      },
    },
    entries(config.bundles),
  ];
};
