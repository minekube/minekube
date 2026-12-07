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
| The relay (`dev`, `relay`, `server --network`) | built with Cargo | this platform's `minekube-relay-<os>-<arch>` from the distribution into `cache/<build>`, checked against the manifest |
| The local API (`dev`, `api`, `server --network`) | its bundle built from `apps/api` with `alchemy dev` into `cache/minekube-api-<hash>.json` once per change; the `workerd` Alchemy runs | the distribution's `minekube-api.json`; `workerd` from npm into `cache/workerd-<version>`, checked against npm's SHA-512 |

Both run the API the same way (`api-bundle.ts`): `mk` writes workerd's config for the bundle into the slot's `api` directory of the home (`api-<slot>` past slot 0), where the API keeps its Durable Objects and bucket, and runs workerd on it. `MINEKUBE_HOME` moves the home in both; `MINEKUBE_DIST` names the distribution (a release built with `--dist <url>` has it as its default). `--java` overrides the Java of `server` and `daemon`.

## Develop a game live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # the one local Paper server, in the home's server (.dev/server here)
bun tools/minekube-cli/cli.ts server exec op Bot                # a console command on it, over its RCON
mise exec -- bun tools/minekube-cli/cli.ts server --slot 2       # another dev setup: every port + 200, in server-2
bun tools/minekube-cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads the pinned Paper build (checksum verified), builds `apps/paper-runtime` (a release downloads it), installs it, and runs the server in the foreground on port 25569. The runtime writes the types of the server's Paper API into `plugins/Minekube/types` when it starts (only the first start of a new Paper build or runtime takes the time). `dev` is `vite dev` of the project: it loads the project's own `@minekube/vite` (`project.ts`), builds every bundle its `vite.config.ts` names in Vite's watch mode into `.minekube/dev`, each with its platform's prelude first (`@minekube/paper/prelude` for `paper`), and writes each build atomically where its platform runs: a `paper` bundle to `plugins/Minekube/games/<name>.js`. Rolldown watches every module a bundle imports, the SDK sources included. The runtime swaps the game on the next tick. `dev` first runs `mk types`, which generates the types of the platform versions `vite.config.ts` names into the project's `types/` from those builds' jars, without a server, and runs `bun install` when they changed: no package ships the platform types.

`dev` shows a person at a terminal a full-screen view (`dev-tui/`): each part's state, what to do next, and the log with a tab for each source, with keys: `c` client, `r` reload, `d` deploy (it asks, then follows the rollout), `v` versions and rollback, `/` a console over RCON, `e` editor, `t` devtools, `o` docs, `y` copy, `?` every key, `x` quit. A pipe, a coding agent and `--plain` get what each part says as lines with its source in front (`build`, `server`, each instance by name, `api`, `relay`, `host`; `lines.ts`). Ctrl-C stops each part it started, saying when each has; a second Ctrl-C kills the servers it started.

## Develop a proxy bundle live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --network --accept-eula   # Velocity in front of two Paper servers, in .dev/network
bun tools/minekube-cli/cli.ts dev examples/lobby                              # build, install on the proxy, reinstall on save
```

`server --network` downloads the Velocity build pinned in `apps/velocity-runtime/gradle.properties`, builds both runtimes, starts the API in `workerd` (`mk api`, port 4776) unless it runs, and the relay (`mk relay`) on port 25577, where players join, and runs Velocity in the foreground on 127.0.0.1:25578 (offline mode, modern forwarding) in front of `lobby` (127.0.0.1:25580, RCON 25590) and `arena` (127.0.0.1:25581, RCON 25591), each with a connector that the relay and Velocity reach over iroh (Velocity finds the servers by label), Paper servers with the Minekube plugin and ViaVersion with ViaBackwards (pinned in `server.ts`, so every client version Velocity serves can play) that accept players only through the proxy and log to their own `logs/latest.log`. Stopping Velocity (`end`, Ctrl-C) stops them. It runs next to `server` without touching it. `dev` builds a project's `velocity` bundles with the `@minekube/velocity` prelude into `plugins/minekube/bundles/<name>.js` on the proxy (`--proxy` names another), next to its `paper` bundles on the dev server, and its `client` bundles into each daemon client's `minekube/bundles`. Both commands send recordings to one Effect UI devtools: whichever starts first serves it on 4774, the other feeds it.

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
mk login --api https://api.minekube.com   # or MINEKUBE_API
```

A Minecraft account is a Minekube account. Join the hub the API names (`play.g.minekube.net` for Minekube's) with Minecraft: Java Edition, click [Log in] in the chat (or type `/login`), and give `login` the code it copies (or `--code`, for an agent). The code works once, for five minutes. The session lives in the home's `sessions.json` (mode 0600), one per API: an access token for an hour, which `mk` refreshes as it needs, until 30 days without use or 90 days after the login. `whoami` shows the account, `logout` ends the session at the API. See `docs/network.md`, "Konten".

`network invite <network>` prints a one-time invite for a server whose environment issues no token a trust rule covers (a cluster without a public issuer, a plain VPS): put it in a file its `connector.json` names as `join.token`, with `join.network`. It lets one key in, once, within the hour (`--hours`, up to a week); from then on the key is the server's identity. `--labels game=parkour` here and on `trust add` gives each server it lets in these labels from the API, for selectors like a target's `selector: "game=parkour"`.

## Build and deploy

A project names its bundles and its targets in `vite.config.ts` with `minekube()` from `@minekube/vite` (`packages/vite`), the same core `vite` and `mk` run:

```sh
mk build .                                   # vite build: dist/ with the bundles and minekube.json
mk network create my-network                 # once, as your account
mk server --join my-network                  # the dev server, public at my-network.<domain>
mk deploy prod                               # build, upload dist/ as a version, deploy it to the target prod
mk versions upload                           # build and upload without deploying
mk versions list                             # the versions, newest first, and where each runs
mk versions deploy <id> --target canary      # deploy an uploaded version
mk deployments list                          # what runs where, since when, by whom
mk rollback --target prod                    # back to the version prod ran before; or name one
mk undeploy canary                           # end the target's deployment; the version stays
```

Every command reads the project's targets (`--root` names the project, the current directory by default) and calls the Minekube API (`MinekubeApi`), nothing else. The API is the local one (`mk api`, `http://localhost:4776`; `--port` runs another) unless `--api`, `MINEKUBE_API` or `api` in `vite.config.ts` names another, in that order: Minekube's (`https://api.minekube.com`) or a self-hosted one. `mk init` writes `api` into `vite.config.ts` when `MINEKUBE_API` or `--api` names one.

`build` writes each bundle as one IIFE into `dist/<name>.js` (one Vite environment per bundle, as Rolldown writes IIFE only for a single entry) and `dist/minekube.json` with each bundle's platform, file and SHA-256, and the targets. `deploy` and `versions upload` build, then upload exactly what `dist/` holds, each file checked against `minekube.json`; client bundles stay on the machine. A version is named by the hash of its bundles; `--message` and `--tag` describe it, by default the subject of the project's last git commit and its hash (12 characters, `-dirty` with uncommitted changes). `deploy` and `versions deploy` point the target's selector at the version (`"*"` is every instance); the instances it picks run it from then on, each the bundles of its platform: the connector of each instance fetches them from the API, checks them against their SHA-256, and writes them where its runtime swaps them in, players connected. Where two selectors pick an instance, the newer deployment wins for a bundle of the same name. A bundle the connector wrote that no deployment gives it any more is removed; bundles placed by hand stay. `rollback` asks the API to point the selector back at the version it ran before (rolling back twice goes forward again) or at the one named, by its id or the first 12 or more characters of it. `undeploy` ends the target's deployment. See `docs/network.md`, "Revision", and `docs/projects.md`.

Planned and refused with "not yet supported" rather than ignored: a target's `hostnames` and `domains`, `dev.name` and `network.routes`. Also planned: `--batch`, a limit on the versions a network keeps, and the update status of each instance.

`server --join <network>` makes the local dev server public in a network you own: `mk` makes an invite for it (`<server>/plugins/Minekube/network-invite`), writes its `connector.json` with the API and the first relay it knows, and turns on online mode, as anyone can reach it then. Players join `<network>.<domain>` without an open port. Run in a project whose `vite.config.ts` has `dev: { join: "<network>" }`, `server` joins that network without the flag, at the project's Minekube API. The invite says where players join and which relays the API knows. `server` without either makes it private again.

## Projects and checks

`init <directory> [--game] [--proxy]` creates a standalone project from `template/`: a game (`src/`, the default), a proxy bundle (`proxy/`, a lobby with `/lobby` and kick fallback), or both, each split into rules, server or proxy half, and tests, with a `vite.config.ts` naming the bundles after the directory (`<name>` for the game, `<name>-network` for the network next to it) and a commented target, the scripts `dev`, `build` and `deploy`, the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill, and an `.mcp.json` for the Effect UI devtools. It takes the SDK packages (`@minekube/paper` and `@minekube/velocity` for their parts, `@minekube/runtime` and `@minekube/vite` always, with every other SDK package packed too, since `@minekube/vite` reads `@minekube/network`), from a checkout packed into the project's `vendor/` (the tarballs `bun publish` would ship), from a release as its distribution's URLs, generates the platform types of the versions it writes (`mk types`), and runs `bun install`. CI creates a game project and one with both parts this way and runs their checks and tests. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the checkout's executables from anywhere, run `bun link --cwd tools/minekube-cli`. Use `minekube` if `mk` already means something else in your shell.
