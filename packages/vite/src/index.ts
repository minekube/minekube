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
import { apiOf, builtForApi, decodeConfig, devInstances, type Options } from "./Config.ts";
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
 * The issuer of `network`'s instance tokens at the Minekube API the project uses: MINEKUBE_API, else `api` in
 * `options`, else the one this package was released for, as `mk deploy` picks it (and hands it on as MINEKUBE_API);
 * in development, without MINEKUBE_API, the one the dev servers join (`dev.join`'s, else the local one). A backend of the project trusts it to
 * know which server calls (`Instance.token` in a bundle), such as a Worker in the same `vite.config.ts`:
 *
 * ```ts
 * export default defineConfig(({ mode }) => ({
 *   plugins: [cloudflare({ config: { vars: { ISSUER: issuer(project, { network: "play", mode }) } } }), minekube(project)],
 * }));
 * ```
 *
 * Throws outside development when no API is set and this package names none it was released for (a checkout), as
 * a backend built to trust the local one would refuse every server, and for an API over plain HTTP not on this machine, whose keys anyone on the way could swap. The issuer
 * is the API's origin and `/n/<network>`: an API served under a path prefix, or reached as `localhost` here
 * and `127.0.0.1` there, is another issuer.
 */
export const issuer: {
  (issuer: IssuerOptions): (options: Options) => string;
  (options: Options, issuer: IssuerOptions): string;
} = dual(2, (options: Options, { network, mode }: IssuerOptions) =>
  Effect.runSync(Effect.gen(function* () {
    const config = yield* decodeConfig(options);
    const override = yield* Config.option(Config.String("MINEKUBE_API"));
    if (Option.isNone(override) && config.api === undefined && Option.isNone(builtForApi) && mode !== "development") {
      return yield* NoIssuer.make({ reason: `no Minekube API for ${mode}; set api in the options or MINEKUBE_API, as for mk deploy` });
    }
    // In development, the API the dev servers get their tokens from, as mk dev ensures them.
    const at = mode === "development" && Option.isNone(override) ? (yield* devInstances(config)).api : yield* apiOf(config, override);
    const parsed = URL.parse(at);
    if (parsed === null) return yield* NoIssuer.make({ reason: `MINEKUBE_API=${at} names an API only mk knows; give its URL` });
    const api = parsed;
    if (api.protocol !== "https:" && !loopback.includes(api.hostname)) {
      return yield* NoIssuer.make({ reason: `${api.origin} is not on this machine, so reach it over https` });
    }
    return issuerOf(api.origin, network);
  })));

/** Hosts plain HTTP stays on this machine for. */
const loopback = ["localhost", "127.0.0.1", "[::1]"];
