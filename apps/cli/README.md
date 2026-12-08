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
| The local API (`dev`, `api`, `server --network`) | its bundle built from `apps/platform/api` with `alchemy dev` into `cache/minekube-api-<hash>.json` once per change; the `workerd` Alchemy runs | the distribution's `minekube-api.json`; `workerd` from npm into `cache/workerd-<version>`, checked against npm's SHA-512 |

Both run the API the same way (`api-bundle.ts`): `mk` writes workerd's config for the bundle into the slot's `api` directory of the home (`api-<slot>` past slot 0), where the API keeps its Durable Objects and bucket, and runs workerd on it. `MINEKUBE_HOME` moves the home in both; `MINEKUBE_DIST` names the distribution (a release built with `--dist <url>` has it as its default). `--java` overrides the Java of `server` and `daemon`.

## Develop a game live

```sh
mise exec -- bun apps/cli/cli.ts server --accept-eula   # the one local Paper server, in the home's server (.dev/server here)
bun apps/cli/cli.ts server exec op Bot                # a console command on it, over its RCON
mise exec -- bun apps/cli/cli.ts server --slot 2       # another dev setup: every port + 200, in server-2
bun apps/cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads the pinned Paper build (checksum verified), builds `apps/runtimes/paper` (a release downloads it), installs it, and runs the server in the foreground on port 25569. The runtime writes the types of the server's Paper API into `plugins/Minekube/types` when it starts (only the first start of a new Paper build or runtime takes the time). `dev` is `alchemy dev` on the project's stack (`stack.ts`, `dev.ts`): it runs the project's own Alchemy with the local Minekube API of its slot, builds every bundle the stack declares with Vite's watch mode, each with its platform's prelude first (`@minekube/paper/prelude` for `paper`), and publishes each build that worked as a version to the servers the stack's deployments name; for the dev server, a `paper` bundle goes to `plugins/Minekube/games/<name>.js`. Rolldown watches every module a bundle imports, the SDK sources included. The runtime swaps the game on the next tick. `dev` first runs `mk types`, which generates the types of the platform versions the stack names into the project's `types/` from those builds' jars, without a server, and runs `bun install` when they changed: no package ships the platform types.

`dev` shows a person at a terminal a full-screen view (`dev-tui/`): each part's state, what to do next, and the log with a tab for each source, with keys: `c` client, `r` reload, `d` deploy (it asks, then follows the rollout), `v` versions and rollback, `/` a console over RCON, `e` editor, `t` devtools, `o` docs, `y` copy, `?` every key, `x` quit. A pipe, a coding agent and `--plain` get what each part says as lines with its source in front (`build`, `server`, each instance by name, `api`, `relay`, `host`; `lines.ts`). Ctrl-C stops each part it started, saying when each has; a second Ctrl-C kills the servers it started.

## Develop a proxy bundle live

```sh
mise exec -- bun apps/cli/cli.ts server --network --accept-eula   # Velocity in front of two Paper servers, in .dev/network
bun apps/cli/cli.ts dev examples/lobby                              # build, install on the proxy, reinstall on save
```

`server --network` downloads the Velocity build pinned in `apps/runtimes/velocity/gradle.properties`, builds both runtimes, starts the API in `workerd` (`mk api`, port 4776) unless it runs, and the relay (`mk relay`) on port 25577, where players join, and runs Velocity in the foreground on 127.0.0.1:25578 (offline mode, modern forwarding) in front of `lobby` (127.0.0.1:25580, RCON 25590) and `arena` (127.0.0.1:25581, RCON 25591), each with a connector that the relay and Velocity reach over iroh (Velocity finds the servers by label), Paper servers with the Minekube plugin and ViaVersion with ViaBackwards (pinned in `server.ts`, so every client version Velocity serves can play) that accept players only through the proxy and log to their own `logs/latest.log`. Stopping Velocity (`end`, Ctrl-C) stops them. It runs next to `server` without touching it. `dev` builds a project's `velocity` bundles with the `@minekube/velocity` prelude into `plugins/minekube/bundles/<name>.js` on the proxy (`--proxy` names another), next to its `paper` bundles on the dev server, and its `client` bundles into each daemon client's `minekube/bundles`. Both commands send recordings to one Effect UI devtools: whichever starts first serves it on 4774, the other feeds it.

## Play from a client

```sh
bun apps/cli/cli.ts daemon              # the Minekube daemon on 127.0.0.1:4775
bun apps/cli/cli.ts client --name Bot   # a Minecraft client in the daemon that joins the dev server
```

`daemon` runs clients behind an HTTP API (Effect `HttpApi`, defined in `api.ts`): `/clients` to start, list and stop them, `/clients/<name>/bundles` to install and remove bundles, and `/clients/<name>/events`, Server-Sent Events with the client's state, its log lines and every frame its bundles record. The OpenAPI document is at `/openapi.json`, a reference page at `/docs`. It listens on loopback only.

To start a client, the daemon downloads the Minecraft and Fabric versions pinned in `apps/runtimes/fabric/gradle.properties` from Mojang's and Fabric's metadata (checksums verified, cached in the home's `minecraft`), builds the client runtime (a release downloads it), and starts an offline-mode client in the home's `clients/<name>` with its window hidden. Bundles in its `minekube/bundles` run on the client thread and reload on change, like games on the server. A client created with `minecraft` (`mk client --minecraft 1.21.4`) is that version as Mojang ships it instead, installed the same way: no Fabric, no runtime, no bundles, its window shown. The client version matrix (`bun run test:matrix`) uses it.

`client` starts one through the daemon and prints its events until you stop it, which stops the client (`--show-window` shows its window, `--daemon` names another daemon). Tests use the same API through `HttpApiClient`: `examples/launcher/launcher.e2e.ts` runs the daemon in its own process (`layer` from `@minekube/cli/daemon`), `daemon.test.ts` with a fake `Launcher` instead of Minecraft.

## Log in

```sh
mk login --api https://api.minekube.com   # or MINEKUBE_API
```

A Minecraft account is a Minekube account. Join the hub the API names (`play.g.minekube.net` for Minekube's) with Minecraft: Java Edition, click [Log in] in the chat (or type `/login`), and give `login` the code it copies (or `--code`, for an agent). The code works once, for five minutes. The session lives in the home's `sessions.json` (mode 0600), one per API: an access token for an hour, which `mk` refreshes as it needs, until 30 days without use or 90 days after the login. `whoami` shows the account, `logout` ends the session at the API. See `docs/network.md`, "Konten".

`network invite <network>` prints a one-time invite for a server whose environment issues no token an OIDC rule covers (a cluster without a public issuer, a plain VPS): put it in a file its `connector.json` names as `join.token`, with `join.network`. It lets one key in, once, within the hour (`--hours`, up to a week); from then on the key is the server's identity. `--labels game=parkour` here and on `trust add` gives each server it lets in these labels from the API, for selectors like a deployment's `on: "game=parkour"`.

## Build and deploy

A project is an Alchemy stack, `alchemy.run.ts`, with `@minekube/alchemy` (`packages/sdk/alchemy`): it declares the network, its servers, routes, bundles and deployments, and each resource calls only the Minekube API. `mk dev`, `mk deploy`, `mk plan` and `mk destroy` run the project's own Alchemy on it.

```sh
mk network create my-network                 # once, as your account (the stack's Network also creates it)
mk server --join my-network                  # the dev server, public at my-network.<domain>
mk plan                                      # what a deploy would create, update, replace or delete
mk deploy [stage]                            # build, upload the bundles as a version, create what is missing, roll out (default stage prod)
mk destroy [stage]                           # take the stage's resources away; retained volumes and networks stay
mk versions list --network my-network        # the versions, newest first, and where each runs
mk versions deploy <id> --network my-network --selector game=arena   # deploy a version that exists
mk deployments list --network my-network    # what runs where, since when, by whom
mk rollback --network my-network             # back to the version the selector ran before; or name one
mk undeploy --network my-network --selector channel=canary  # end that deployment; the version stays
mk route set arena "game=arena" --network my-network        # a hostname of the network and where it leads (also list, remove)
```

Every command calls the Minekube API (`MinekubeApi`), nothing else, and the stack's resources do the same. `mk versions`, `mk deployments`, `mk rollback`, `mk undeploy`, `mk instances` and `mk route` are views and one-off changes of the API; the next `mk deploy` makes what the stack says again. The API is Minekube's (`https://api.minekube.com`, or the one this build was made for) unless `--api` or `MINEKUBE_API` names another: `local` for the one on this machine (`mk api`, `http://localhost:4776`; `--port` runs another), `staging`, or a self-hosted URL. `Minekube.providers({ api })` in the stack names one too, which `mk init` writes when `--api` or `MINEKUBE_API` names one. `mk dev` always runs against the local API of its slot. `--root` names the project (the current directory by default); `--yes` skips Alchemy's question, which an agent must pass; `--json` prints one stable summary of each resource.

Each bundle is built with Vite without a `vite.config.ts`, as one IIFE (one build per bundle) with a `minekube.json` naming each bundle's platform, file and SHA-256 (`Manifest`); the deploy uploads exactly those files, each checked against it, and client bundles stay on the machine. A version is named by the hash of its bundles; `message` on the `Deployment` describes it, by default the subject of the project's last git commit and its hash (12 characters, `-dirty` with uncommitted changes). A deployment points a selector at the version (`"*"` is every instance); the instances it picks run it from then on, each the bundles of its platform: the connector of each instance fetches them from the API, checks them against their SHA-256, and writes them where its runtime swaps them in, players connected. Where two selectors pick an instance, the newer deployment wins for a bundle of the same name. A bundle the connector wrote that no deployment gives it any more is removed; bundles placed by hand stay. `rollback` asks the API to point the selector back at the version it ran before (rolling back twice goes forward again) or at the one named, by its id or the first 12 or more characters of it. `undeploy` ends the selector's deployment. See `docs/network.md`, "Revision", and `docs/projects.md`.

Planned: custom domains, `--batch`, a limit on the versions a network keeps, and the update status of each instance.

`server --join <network>` makes the local dev server public in a network you own: `mk` makes an invite for it (`<server>/plugins/Minekube/network-invite`), writes its `connector.json` with the API and the first relay it knows, and turns on online mode, as anyone can reach it then; at the local API (`--api local`), which only this machine reaches, it stays offline, so a test's bot can join. Players join `<network>.<domain>` without an open port. The invite says where players join and which relays the API knows. `server` without the flag makes it private again.

## Projects and checks

`init <directory> [--game] [--proxy]` creates a standalone project from `template/`: a game (`src/`, the default), a proxy bundle (`proxy/`, a lobby with `/lobby` and kick fallback), or both, each split into rules, server or proxy half, and tests, with an `alchemy.run.ts` that declares the network (named after the directory for `prod`), the platform versions, the server and the deployment, and the bundles named after the directory, the scripts `dev`, `plan` and `deploy`, the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill, and an `.mcp.json` for the Effect UI devtools. It takes the SDK packages (`@minekube/paper` and `@minekube/velocity` for their parts, `@minekube/alchemy` and `@minekube/runtime` always, with every other SDK package packed too, since `@minekube/alchemy` reads `@minekube/network`), from a checkout packed into the project's `vendor/` (the tarballs `bun publish` would ship), from a release as its distribution's URLs, generates the platform types of the versions it writes (`mk types`), and runs `bun install`. CI creates a game project and one with both parts this way and runs their checks and tests. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the checkout's executables from anywhere, run `bun link --cwd apps/cli`. Use `minekube` if `mk` already means something else in your shell.
