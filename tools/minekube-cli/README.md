# Minekube CLI

`minekube` (short: `mk`), using Bun 1.4.4. `minekube --help` and each command's `--help` are the reference for options.

## Checkout and release

The CLI runs from a Minekube checkout or as a release. A release is the package `bun run dist` builds (`release.ts`): the CLI bundled into one `cli.js`, its `template/`, and `manifest.json` with the versions it runs and the SHA-256 of every file of its distribution. Someone without the checkout installs the newest build of `main` with `bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz`; CI publishes every build as a GitHub Release, whose assets are its distribution. The manifest decides which one runs (`installation.ts`):

| | Checkout | Release |
|---|---|---|
| State (the Minekube home: `server`, `network`, `clients`, `minecraft`, `cache`) | the repo's `.dev` | `~/.minekube` |
| Java | `java` from the PATH (`mise exec`) | the pinned Oracle GraalVM, downloaded into `cache/graalvm-jdk-<version>` and checked against Oracle's SHA-256 |
| Runtime jars | built with Gradle | downloaded from `MINEKUBE_DIST/<build>/` into `cache/<build>`, checked against the manifest |
| Versions (Paper, Velocity, Minecraft, Fabric, GraalVM) | `gradle.properties`, `mise.toml` | the manifest |
| SDK packages of `mk init` | packed into the project's `vendor/` | the distribution's tarball URLs |
| `server --network`, `relay`, `registry` | built from the checkout | not yet |

`MINEKUBE_HOME` moves the home in both; `MINEKUBE_DIST` names the distribution (a release built with `--dist <url>` has it as its default). `--java` overrides the Java of `server` and `daemon`.

## Develop a game live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # the one local Paper server, in the home's server (.dev/server here)
bun tools/minekube-cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads the pinned Paper build (checksum verified), builds `apps/paper-runtime` (a release downloads it), installs it, and runs the server in the foreground on port 25569. The runtime writes the types of the server's Paper API into `plugins/MinekubeGames/types` when it starts (only the first start of a new Paper build or runtime takes the time). `dev` bundles `src/game.ts` with the `@minekube/games` prelude, writes it atomically to `plugins/MinekubeGames/games/<folder name>.js`, and watches the game and the SDK sources. The runtime swaps the game on the next tick. A project with `types/paper` or `types/velocity` (every project from `mk init`) first gets the dev server's and the dev proxy's types copied there, and `bun install` when they changed: no package ships the platform types.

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

To start a client, the daemon downloads the Minecraft and Fabric versions pinned in `apps/fabric-runtime/gradle.properties` from Mojang's and Fabric's metadata (checksums verified, cached in the home's `minecraft`), builds the client runtime (a release downloads it), and starts an offline-mode client in the home's `clients/<name>` with its window hidden. Bundles in its `minekube/bundles` run on the client thread and reload on change, like games on the server. A client created with `minecraft` (`mk client --minecraft 1.21.4`) is that version as Mojang ships it instead, installed the same way: no Fabric, no runtime, no bundles, its window shown. The client version matrix (`bun run test:matrix`) uses it.

`client` starts one through the daemon and prints its events until you stop it, which stops the client (`--show-window` shows its window, `--daemon` names another daemon). Tests use the same API through `HttpApiClient`: `examples/launcher/launcher.e2e.ts` runs the daemon in its own process (`layer` from `@minekube/cli/daemon`), `daemon.test.ts` with a fake `Launcher` instead of Minecraft.

## Log in

```sh
mk login --registry https://registry.staging.minekube.net   # or MINEKUBE_REGISTRY
```

A Minecraft account is a Minekube account. Join the hub (`play.<domain>` for `registry.<domain>`) with Minecraft: Java Edition, click [Log in] in the chat (or type `/login`), and give `login` the code it copies (or `--code`, for an agent). The code works once, for five minutes. The session lives in the home's `sessions.json` (mode 0600), one per registry: an access token for an hour, which `mk` refreshes as it needs, until 30 days without use or 90 days after the login. `whoami` shows the account, `logout` ends the session at the registry. See `docs/network.md`, "Konten".

`network invite <network>` prints a one-time invite for a server whose environment issues no token a trust rule covers (a cluster without a public issuer, a plain VPS): put it in a file its `connector.json` names as `join.token`, with `join.network`. It lets one key in, once, within the hour (`--hours`, up to a week); from then on the key is the server's identity. `--labels game=parkour` here and on `trust add` gives each server it lets in these labels from the registry, for selectors like `mk publish -l game=parkour`.

## Publish to a network

```sh
mk network create my-network                 # once, as your account
mk server --join my-network                  # the dev server, public at my-network.<domain>
mk publish --network my-network              # this project, to every instance
mk publish --network my-network -l channel=canary
mk revisions --network my-network            # what runs where; roll back with --revision <id>
mk unpublish --network my-network            # end the assignment to every instance; -l for a selector's
```

`server --join <network>` makes the local dev server public in a network you own: `mk` makes an invite for it (`<server>/plugins/MinekubeGames/network-invite`), writes its `connector.json` with the registry and its relay (`relay.<domain>` for `registry.<domain>`), and turns on online mode, as anyone can reach it then. Players join `<network>.<domain>` without an open port. `server` without it makes it private again.

`publish` builds the project as `mk dev` does and uploads its bundles as a revision, which the selector's instances run from then on, each the bundles of its platform: the connector of each instance fetches them from the registry, checks them against their SHA-256, and writes them where its runtime swaps them in, players connected. A selector's next `publish` replaces its revision; where two selectors pick an instance, the later one wins for a bundle of the same name. A bundle the connector wrote that is no longer assigned is removed; bundles placed by hand stay. See `docs/network.md`, "Revision".

## Projects and checks

`init <directory> [--game] [--network]` creates a standalone project from `template/`: a game (`src/`, the default), a network bundle (`network/`, a lobby with `/lobby` and kick fallback), or both, each split into rules, server or proxy half, and tests, with the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill, and an `.mcp.json` for the Effect UI devtools. It takes the SDK packages the project's parts need (`@minekube/games`, `@minekube/network`, and `@minekube/runtime`), from a checkout packed into the project's `vendor/` (the tarballs `bun publish` would ship), from a release as its distribution's URLs, puts the dev servers' types into `types/` if they ran already (from a checkout, else those `bun run types` generated), and runs `bun install`. CI creates a game project and one with both parts this way and runs their checks and tests. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the checkout's executables from anywhere, run `bun link --cwd tools/minekube-cli`. Use `minekube` if `mk` already means something else in your shell.
