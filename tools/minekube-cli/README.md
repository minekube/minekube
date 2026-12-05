# Minekube CLI

`minekube` (short: `mk`) from the Minekube checkout, using Bun 1.4.4. `minekube --help` and each command's `--help` are the reference for options.

## Develop a game live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # the one local Paper server, in .dev/server
bun tools/minekube-cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads the Paper build pinned in `apps/paper-runtime/gradle.properties` (checksum verified), builds `apps/paper-runtime`, installs it, and runs the server in the foreground on port 25569. `dev` bundles `src/game.ts` with the `@minekube/games` prelude, writes it atomically to `plugins/MinekubeGames/games/<folder name>.js`, and watches the game and the SDK sources. The runtime swaps the game on the next tick.

## Develop a network live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --network --accept-eula   # Velocity in front of two Paper servers, in .dev/network
bun tools/minekube-cli/cli.ts dev examples/lobby-network                      # build, install on the proxy, reinstall on save
```

`server --network` downloads the Velocity build pinned in `apps/velocity-runtime/gradle.properties`, builds both runtimes, starts the registry in `workerd` (`mk registry`, port 4776) unless it runs, and the relay (`mk relay`) on port 25577, where players join, and runs Velocity in the foreground on 127.0.0.1:25578 (offline mode, modern forwarding) in front of `lobby` (127.0.0.1:25580, RCON 25590) and `arena` (127.0.0.1:25581, RCON 25591), each with a connector that the relay and Velocity reach over iroh (Velocity finds the servers by label), Paper servers with the games runtime and ViaVersion with ViaBackwards (pinned in `server.ts`, so every client version Velocity serves can play) that accept players only through the proxy and log to their own `logs/latest.log`. Stopping Velocity (`end`, Ctrl-C) stops them. It runs next to `server` without touching it. `dev` bundles a project's `network/velocity.ts` with the `@minekube/network` prelude into `plugins/minekube-network/bundles/<folder name>.js` on the proxy (`--proxy` names another), next to `src/game.ts` on the dev server when the project has both. Both commands send recordings to one Effect UI devtools: whichever starts first serves it on 4774, the other feeds it.

## Play from a client

```sh
bun tools/minekube-cli/cli.ts daemon              # the Minekube daemon on 127.0.0.1:4775
bun tools/minekube-cli/cli.ts client --name Bot   # a Minecraft client in the daemon that joins the dev server
```

`daemon` runs clients behind an HTTP API (Effect `HttpApi`, defined in `api.ts`): `/clients` to start, list and stop them, `/clients/<name>/bundles` to install and remove bundles, and `/clients/<name>/events`, Server-Sent Events with the client's state, its log lines and every frame its bundles record. The OpenAPI document is at `/openapi.json`, a reference page at `/docs`. It listens on loopback only.

To start a client, the daemon downloads the Minecraft and Fabric versions pinned in `apps/fabric-runtime/gradle.properties` from Mojang's and Fabric's metadata (checksums verified, cached in `.dev/minecraft`), builds the client runtime, and starts an offline-mode client in `.dev/clients/<name>` with its window hidden. Bundles in its `minekube/bundles` run on the client thread and reload on change, like games on the server. A client created with `minecraft` (`mk client --minecraft 1.21.4`) is that version as Mojang ships it instead, installed the same way: no Fabric, no runtime, no bundles, its window shown. The client version matrix (`bun run test:matrix`) uses it.

`client` starts one through the daemon and prints its events until you stop it, which stops the client (`--show-window` shows its window, `--daemon` names another daemon). Tests use the same API through `HttpApiClient`: `examples/launcher/launcher.e2e.ts` runs the daemon in its own process (`layer` from `@minekube/cli/daemon`), `daemon.test.ts` with a fake `Launcher` instead of Minecraft.

## Projects and checks

`init <directory> [--game] [--network]` creates a standalone project from `template/`: a game (`src/`, the default), a network bundle (`network/`, a lobby with `/lobby` and kick fallback), or both, each split into rules, server or proxy half, and tests, with the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill, and an `.mcp.json` for the Effect UI devtools. It packs the SDK packages the project's parts need (`@minekube/games` and `@minekube/paper`, `@minekube/network` and `@minekube/velocity`, and `@minekube/runtime`) from this checkout into the project's `vendor/` (the tarballs `bun publish` would ship) and runs `bun install`. CI creates a game project and one with both parts this way and runs their checks and tests. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the executables from anywhere, run `bun link --cwd tools/minekube-cli`. Use `minekube` if `mk` already means something else in your shell.
