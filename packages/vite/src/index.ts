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
import { Config, Effect, Fiber, Option, Schema } from "effect";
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

/** `issuer` would name an issuer the backend must not trust. */
export class NoIssuer extends Schema.TaggedError<NoIssuer, { readonly brand: unique symbol }>()("NoIssuer", { reason: Schema.String }) {
  override get message() {
    return `issuer: ${this.reason}`;
  }
}

/** Which network's issuer, for which Vite mode: `mode` as `defineConfig(({ mode }) => …)` gets it. */
export interface IssuerOptions {
  readonly network: string;
  readonly mode: string;
}

/**
 * The issuer of `network`'s instance tokens at the registry the project uses: MINEKUBE_REGISTRY, else `registry` in
 * `options`, else, in development only, the local one, as `mk deploy` picks it. A backend of the project trusts it to
 * know which server calls (`Instance.token` in a bundle), such as a Worker in the same `vite.config.ts`:
 *
 * ```ts
 * export default defineConfig(({ mode }) => ({
 *   plugins: [cloudflare({ config: { vars: { ISSUER: issuer(project, { network: "play", mode }) } } }), minekube(project)],
 * }));
 * ```
 *
 * Throws outside development when no registry is set, as a backend built to trust the local one would refuse every
 * server, and for a registry over plain HTTP but on this machine, whose keys anyone on the way could swap. The issuer
 * is the registry's origin and `/n/<network>`: a registry served under a path prefix, or reached as `localhost` here
 * and `127.0.0.1` there, is another issuer.
 */
export const issuer: {
  (issuer: IssuerOptions): (options: Options) => string;
  (options: Options, issuer: IssuerOptions): string;
} = dual(2, (options: Options, { network, mode }: IssuerOptions) =>
  Effect.runSync(Effect.gen(function* () {
    const config = yield* decodeConfig(options);
    const override = yield* Config.option(Config.String("MINEKUBE_REGISTRY"));
    if (Option.isNone(override) && config.registry === undefined && mode !== "development") {
      return yield* NoIssuer.make({ reason: `no registry for ${mode}; set registry in the options or MINEKUBE_REGISTRY, as for mk deploy` });
    }
    const at = yield* registryOf(config, override);
    const registry = new URL(at);
    if (registry.protocol !== "https:" && !loopback.includes(registry.hostname)) {
      return yield* NoIssuer.make({ reason: `${registry.origin} is not on this machine, so reach it over https` });
    }
    return issuerOf(registry.origin, network);
  })));

/** Hosts plain HTTP stays on this machine for. */
const loopback = ["localhost", "127.0.0.1", "[::1]"];
