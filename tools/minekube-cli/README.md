# Minekube CLI

`minekube` (short: `mk`) from the Minekube checkout, using Bun 1.4.4. `minekube --help` and each command's `--help` are the reference for options.

## Develop a game live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # the one local Paper server, in .dev/server
bun tools/minekube-cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads the Paper build pinned in `apps/paper-runtime/gradle.properties` (checksum verified), builds `apps/paper-runtime`, installs it, and runs the server in the foreground on port 25569. `dev` bundles `src/game.ts` with the `@minekube/games` prelude, writes it atomically to `plugins/MinekubeGames/games/<folder name>.js`, and watches the game and the SDK sources. The runtime swaps the game on the next tick.

## Play from a client

```sh
bun tools/minekube-cli/cli.ts daemon              # the Minekube daemon on 127.0.0.1:4775
bun tools/minekube-cli/cli.ts client --name Bot   # a Minecraft client in the daemon that joins the dev server
```

`daemon` runs clients behind an HTTP API (Effect `HttpApi`, defined in `api.ts`): `/clients` to start, list and stop them, `/clients/<name>/bundles` to install and remove bundles, and `/clients/<name>/events`, Server-Sent Events with the client's state, its log lines and every frame its bundles record. The OpenAPI document is at `/openapi.json`, a reference page at `/docs`. It listens on loopback only.

To start a client, the daemon downloads the Minecraft and Fabric versions pinned in `apps/fabric-runtime/gradle.properties` from Mojang's and Fabric's metadata (checksums verified, cached in `.dev/minecraft`), builds the client runtime, and starts an offline-mode client in `.dev/clients/<name>` with its window hidden. Bundles in its `minekube/bundles` run on the client thread and reload on change, like games on the server.

`client` starts one through the daemon and prints its events until you stop it, which stops the client (`--show-window` shows its window, `--daemon` names another daemon). Tests use the same API through `HttpApiClient`: `examples/launcher/launcher.e2e.ts` runs the daemon in its own process (`layer` from `@minekube/cli/daemon`), `daemon.test.ts` with a fake `Launcher` instead of Minecraft.

## Projects and checks

`init <directory>` creates a standalone game project from `template/`: a small game split into rules, server half, and tests, the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill, and an `.mcp.json` for the Effect UI devtools. It packs `@minekube/games`, `@minekube/runtime` and `@minekube/paper` from this checkout into the project's `vendor/` (the tarballs `bun publish` would ship) and runs `bun install`. CI creates a project this way and runs its check and tests. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the executables from anywhere, run `bun link --cwd tools/minekube-cli`. Use `minekube` if `mk` already means something else in your shell.
