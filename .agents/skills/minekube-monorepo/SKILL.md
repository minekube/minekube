---
name: minekube-monorepo
description: Work on the Minekube platform in the Minekube monorepo itself, the Minekube plugin for Paper and Velocity (the Minekube Games runtime and the Minekube Connect connector), the Fabric client runtime, the type and Schema generator, the @minekube/games and @minekube/client SDKs, the mk CLI and its project template, the example games, and the public minekube-games skill. Use for any change in this repository, including example games, and when verifying or debugging the platform on the local dev server.
---

# Working in the Minekube monorepo

This repo builds the platform that game developers use. What they see is the public [`minekube-games` skill](../../../tools/minekube-cli/template/.agents/skills/minekube-games/SKILL.md), shipped by `mk init`. This skill covers what lies behind it. For how a game is written, read the public references:

- [game structure](../../../tools/minekube-cli/template/.agents/skills/minekube-games/references/game-structure.md)
- [Paper from TypeScript](../../../tools/minekube-cli/template/.agents/skills/minekube-games/references/paper-api.md)
- [testing, recordings, devtools](../../../tools/minekube-cli/template/.agents/skills/minekube-games/references/testing.md)
- [dev loop and runtime messages](../../../tools/minekube-cli/template/.agents/skills/minekube-games/references/dev-loop.md)

Why the platform works this way: [docs/runtime.md](../../../docs/runtime.md). Product direction: [docs/minekube-games.md](../../../docs/minekube-games.md).

## Map

| Path | Is | Owns |
|---|---|---|
| `apps/runtime-core` | Kotlin shared by the three runtimes (a source directory of each) and the generator (`src/typegen`) | bundle load and swap by content revision, `Host` (ownership, timing, reports), `Callbacks` (JS functions Java calls from other threads, onto the bundle thread); the generator from jars to `.d.ts`, Schemas, `index.d.ts` and the runtimes' `interfaces.txt`, run by Gradle (`generateTypes`) and by the Paper and Velocity runtimes on their own server (`PlatformTypes`) |
| `apps/paper-runtime` | The Minekube plugin on Paper (`Minekube`, `com.minekube.paper`) | `GameHost`: Paper listeners, scheduler, the server thread; the server's types into `plugins/Minekube/types` at start; `generateTypes` into `packages/paper` |
| `apps/velocity-runtime` | The Minekube plugin on Velocity (id `minekube`, `com.minekube.velocity`) | `NetworkHost`: listeners, commands (any kind), channels and tasks per revision, the one runtime thread; a Java bootstrap that loads the shipped libraries; the proxy's types into `plugins/minekube/types` at start; `generateTypes` into `packages/velocity` |
| `apps/fabric-runtime` | Fabric client mod | `ClientHost`: the client, tick-based scheduler; `generateTypes` into `packages/minecraft` |
| `packages/paper`, `packages/velocity`, `packages/minecraft` | generated, never edited, never committed (`bun run types`) | types (`paper.d.ts`, `velocity.d.ts`, `minecraft.d.ts`), the `Java` global (`index.d.ts`), `schemas.ts` (data only); only `package.json` is in git |
| `packages/runtime` | what every runtime gives a bundle | `Host`, `Bundle.make` (the lifecycle), `Jvm`, `Mount.mount` (a component under the `Supervisor`, which restarts it on failure, recorded by `Recording`, on the `Tree` host), `testing` (`decodeRecording`), the `prelude` (Web globals: timers, `TextEncoder`, `URL`, `AbortController`, and `WebSocket` and `fetch` on `java.net.http`; `URL`, `Headers`, `FormData` and abort run the web-platform-tests vendored in `test/wpt`) |
| `packages/games` | the SDK games import | `Game` (`Game.mount` is `Mount.mount` with the server's vocabulary and recordings), `Minecraft`, `Paper`, `fromJava`/`toJava` (generic, driven by `Conversions`), `testing` |
| `packages/network` | the SDK network bundles import | `Network` (`make`, `mount`, `component`, `event` and `command` subscriptions, scoped `on`, `register`, `channel`, `future`), the `Velocity` service, `fromJava`/`toJava` |
| `packages/client` | the SDK client bundles import | `Client` (the Minecraft client as a service), `make`, `component` and `mount` (recorded to `<game dir>/minekube/recordings`) |
| `packages/view` | Minecraft in the browser | `Mojang` (version metadata), `Mojang.download` (the whole client JAR, checked by SHA-1, kept in the browser's Cache Storage), `Zip` (files out of a JAR in memory), `Assets` (blockstates, models, block atlas sprites, colormaps, read from the client JAR), `BlockState` (variants, multipart), `Model` (baking, as the client does); `test/models.e2e.ts` with the oracle bundle `test/oracle/blocks.ts` |
| `packages/vite` | `@minekube/vite`, the core `vite` and `mk` share | `Config` (the `minekube()` Schema: bundles, targets, `registry`, `dev`, `network`; planned fields refused where used), `core` (one Vite environment per bundle, a virtual entry with the platform's prelude, `buildApp` writing `dist/` and `minekube.json`, `develop` in watch mode installing every build), `Manifest` (`minekube.json`, hash-checked reads), `Install` (atomic installs, the Minekube home, platform types into `types/`); tests with a fixture project |
| `apps/registry` | the registry of instances and networks (Worker and Durable Objects, Effect, Alchemy) | which key is in which network, claim codes, routes for the relay, peers and selectors for connectors; runs locally with `bun run dev` (`mk registry`), `infra/network.run.ts` deploys it |
| `apps/relay`, `packages/connector`, `packages/connect-wire` | Rust: the relay players connect to, the connector in each endpoint (FFM from the runtimes), the shared wire types | see `docs/connector.md` |
| `infra` | Cloudflare deployment with Alchemy | Worker `Web` on `games.minekube.com` (web app assets plus `/streams/*`), Durable Object `Stream` relaying one world stream to many viewers; `mk share <client>` publishes a daemon client there; `bun run plan` / `bun run deploy` |
| `tools/minekube-cli` | `mk` | `server`, `dev` and `build` (`dev.ts`, through `project.ts`, which loads the project's own `@minekube/vite/core`), `deploy`, `versions`, `deployments`, `rollback`, `undeploy` (`deploy.ts`, thin calls to `RegistryApi`; `deploy.test.ts` runs them against a registry of its own), `daemon` (its API in `api.ts`), `client`, `init`, `check`; devtools relay, RCON, status ping; `template/` for new projects, including the public skill; `installation.ts` (checkout or release, the Minekube home, downloads), `release.ts` (the distribution) |
| `examples/*` | reference games and networks | each one is a complete, tested game or network (`lobby-network`) with recordings |
| `apps/paper-runtime/test`, `apps/velocity-runtime/test` | runtime contract tests | the probe game or network bundle and `runtime.e2e.ts` |
| `examples/*/client`, `examples/*/*.e2e.ts` | player-view tests | a client bundle that plays the game, and the test that runs it in a real client |
| `docs/` | decisions and proposals | `runtime.md`, `craftless.md`, `live-view.md` |
| `vendor/` | pinned upstream checkouts (Gate, Geyserite, Connect) | read only; not part of our checks |

## Commands from the checkout

`mk` is `bun tools/minekube-cli/cli.ts` (or `mk` after `bun link --cwd tools/minekube-cli`). From the checkout it builds the runtimes with Gradle, reads the pins from the repo, runs `java` from the PATH (use `mise exec`), and keeps its state in `.dev` (its Minekube home; `MINEKUBE_HOME` moves it). A release of the CLI (below) has a `manifest.json` next to its code and downloads all of that instead.

After a fresh clone, generate the platform types before anything type-checks: `mise exec -- bun run types` (Gradle's `generateTypes` of the three runtimes into `packages/paper`, `packages/velocity`, `packages/minecraft`).

| Command | Does |
|---|---|
| `mise exec -- mk server` | The one dev server in `.dev/server`: builds and installs the runtime, runs Paper on 25569, RCON on 25575 (password in `server.properties`), devtools on 4774. |
| `mk dev examples/<game>` | `vite dev` of the project: builds every bundle its `vite.config.ts` names in Vite's watch mode, a `paper` bundle onto the dev server, a `velocity` bundle onto the dev proxy; Rolldown watches the SDK sources too. `mk build` is `vite build` into `dist/`. |
| `mise exec -- mk server --network` | The dev network in `.dev/network`: the registry in `workerd` (4776), the relay on 25577 where players join, Velocity on 127.0.0.1:25578 with the network runtime, in front of `lobby` (127.0.0.1:25580, RCON 25590) and `arena` (127.0.0.1:25581, RCON 25591), Paper with modern forwarding and ViaVersion/ViaBackwards, each reachable only through its connector ([docs/connector.md](../../../docs/connector.md)). Runs next to the dev server. |
| `./gradlew jar generateTypes` in `apps/paper-runtime` | Builds the plugin and regenerates `packages/paper`. Use the `mise` Java (GraalVM). |
| `./gradlew jar generateTypes` in `apps/velocity-runtime` | Builds the proxy plugin and regenerates `packages/velocity`. |
| `./gradlew build generateTypes` in `apps/fabric-runtime` | Builds the client mod and regenerates `packages/minecraft`. |
| `mk daemon` | The Minekube daemon on 127.0.0.1:4775: an `HttpApi` (`tools/minekube-cli/api.ts`) that starts clients, installs their bundles and streams their state, log and recordings as SSE. OpenAPI at `/openapi.json`, reference at `/docs`. |
| `mk client [--name Bot] [--show-window]` | A client in the daemon: Fabric and the client runtime, joining the dev server as an offline player, window hidden by default. Prints its events; stopping the command stops the client. Bundles go in `.dev/clients/<name>/minekube/bundles`. `--minecraft <version>` runs that version vanilla instead (no runtime, no bundles, window shown). |
| `mise exec -- bun run types` | Generates the platform types from the pinned jars (`generateTypes` in the three runtimes). They are not in git. |
| `mise exec -- bun run dist` | Builds the distribution into `dist/<build>/` (`tools/minekube-cli/release.ts`): the CLI bundled into one file with its template and `manifest.json`, the SDK tarballs, the runtime jars (this machine's connector only; CI passes `--natives` for all five). |
| `bun run check` | Type check and lint in one run, as a project's `check` does: `effect-tsgo` runs Oxlint's type-aware rules on tsrs with the Effect strict preset (`.oxlintrc.json`), each file in its program: the server's (`tsconfig.json`), client bundles' (`tsconfig.client.json`) and network bundles' (`tsconfig.network.json`), since the `Java` globals can't share one. Warnings fail it too. |
| `bun run test` | Stories and recording replays of `examples` and `packages`, and the daemon's API against a fake client. Runs in CI, with a project fresh from `mk init`. |
| `bun run test:e2e` | Against the running dev server and dev network: the runtime contract tests (RCON, status ping), then the player-view tests, which start a real client (needs `mk dev examples/launcher`, `mk dev examples/browser-wall` with the Kitesurf container from `examples/browser-wall/src/game.ts`, and `mk server --network`; `examples/browser-wall/outage.e2e.ts` runs a Kitesurf container of its own on 8788 and kills it, with the wall on the network's lobby). Local only, CI has no server. |
| `bun run test:release` | The CLI as a user outside the repo gets it (`tools/minekube-cli/release.e2e.ts`): builds the distribution, serves it as `MINEKUBE_DIST`, installs the CLI with `bun add -g` into a temporary `HOME`, then `mk init`, `mk server --accept-eula` (downloads GraalVM, Paper, the runtime), `mk dev .` until `Installed`, and the project's `check` and tests. Uses the dev server's ports: stop `mk server` first. Downloads about 1 GB into a temporary HOME; local only. |
| `bun run test:matrix` | The client version matrix: the official client of every protocol Velocity serves from 1.20.5 on joins the dev network one at a time and must land in the lobby, get `/lobby`'s answer and survive a kick (`examples/lobby-network/matrix.e2e.ts`). `MINEKUBE_CLIENT_VERSIONS=1.21.4,26.3` picks versions. Opens a window per client; local only, not part of `test:e2e`. |
| `bun run build` | The web app. |

Before starting a server, check whether 25569 is listening. Restart only for a new plugin jar or a `server.properties` change, and say so first.

## Releases

`bun run dist` builds `dist/<build>/` (`<build>` is `git describe --always --dirty --abbrev=12`), the folder a host serves under `MINEKUBE_DIST`:

| File | Is |
|---|---|
| `manifest.json` | `build`, `version`, `versions` (GraalVM, Paper and Velocity builds, Minecraft and Fabric Loader), `graalvm` (Oracle's URL, SHA-256 and size per platform), `files` (SHA-256 and size of everything below but the CLI) |
| `minekube-cli.tgz` | `bun add -g` installs `mk`: `cli.js` (the CLI bundled, no dependencies), `template/`, the same `manifest.json` |
| `minekube-runtime.tgz`, `minekube-games.tgz`, `minekube-network.tgz` | the SDK packages a project's `package.json` names by URL |
| `minekube-paper-runtime.jar`, `minekube-velocity-runtime.jar`, `minekube-fabric-runtime.jar` | the runtimes, the first two with every platform's connector in CI |

Every build of `main` that passes CI is a GitHub Release (`release` in ci.yml), tagged `<build>`, with these files as its assets and `--dist https://github.com/minekube/minekube/releases/download`, so `<dist>/<build>/<file>` is the asset's URL. The newest is `latest`: `bun add -g https://github.com/minekube/minekube/releases/latest/download/minekube-cli.tgz`.

The released CLI keeps everything in `~/.minekube` (`MINEKUBE_HOME`): `server`, `network`, `clients`, `minecraft` (the client cache), and `cache` with `graalvm-jdk-<version>` and `<build>/` (the runtime jars). It downloads from `MINEKUBE_DIST/<build>/` (or the manifest's `dist`, set with `--dist`) and verifies each file against the manifest before it gets its name. The GraalVM SHA-256 is Oracle's own (`opc-meta-content-sha256` of its download), read by `release.ts`. Oracle builds GraalVM 25 for neither macOS on x86-64 nor Linux on musl: there `--java` names a Java 25.

## Changing each part

**Runtime (`apps/paper-runtime`).** Mechanism only (see its `AGENTS.md`). One jar for Paper 1.21 and newer: it compiles against the oldest supported API to Java 21 bytecode, so API that only newer servers have fails the build. A change is a guarantee for every game: add a case to `test/runtime.e2e.ts` that shows it, with the probe game as the only game. After a new jar, restart the dev server and run `bun run test:e2e`.

**Generator (`apps/runtime-core/src/typegen`).** Change the generator, never `packages/paper` or `packages/minecraft`. Its output must be byte-identical across runs: sort anything reflection returns. It runs in two places: Gradle's `generateTypes` (from the pinned jars, for the monorepo) and the Paper and Velocity runtimes at start (`PlatformTypes`, from the jars their server loaded, for a project's `types/`, written again only when those jars or the runtime jar change). So it is runtime code: Java 21 for Paper, ASM loaded through `plugin.yml` and bundled for Velocity. It marks obligations as types: `this: Guarded` plus `Throws<A, E>` for declared checked exceptions, `Resource<A>` where ownership of an `AutoCloseable` is certain (constructors, `new…`/`open…`/`create…`, IO factories). Mark only what is certain: a false `Resource` invites closing a shared object. `Jvm` in `packages/runtime` is the only way through, and the probe proves it on the server. It generates from the build pinned in `gradle.properties` (the dev server's too); `@minekube/paper` is the only version-specific package, and `@minekube/games` takes it as a peer dependency. Changing the pin: edit `gradle.properties`, `bun run types`, typecheck, restart the dev server (`mk server` downloads the pinned build), `bun run test:e2e`. The generated types are never committed (they carry Paper's and Velocity's names); `interfaces.txt` is, and CI fails on its drift. Value types get Schemas by kind: `UUID`, enums (constant names), registry types (their key, found through the `RegistryKey` fields; converted with the server's registry). The generator emits data only: Schemas and a `Conversions` table. The conversion code is generic TypeScript in `packages/games/src/Values.ts`; never write TypeScript logic into the generator's output. A missing Schema belongs here, generated for every type of its kind; `runtime.e2e.ts` checks the conversions on the server. Never add a handwritten Schema for a Paper type to the SDK or a game.

**Velocity runtime (`apps/velocity-runtime`).** Mechanism only, like the Paper runtime (see its `AGENTS.md`). `/lobby`, kick handling and routing are bundles, Minekube's own included. Velocity has no main thread: whatever Velocity calls into JS goes onto the runtime's thread, through the host's handlers or, for any JS function or object Velocity was handed, through runtime-core's `Callbacks`, the same on Paper and the client. A change is a case in `test/runtime.e2e.ts` (status pings to the probe); behavior a player sees is `examples/lobby-network/lobby-network.e2e.ts`, a real client through the proxy. Memory is tight with both dev setups and a client running: stop the network when done.

**Client runtime (`apps/fabric-runtime`).** Mechanism only, like the Paper runtime (see its `AGENTS.md`). A bot action is a bundle calling the client API, never Kotlin. Prove client-side behavior with a player-view test.

**SDKs (`packages/runtime`, `packages/games`, `packages/client`).** Keep them small and close to Effect UI. A missing Web global goes into `packages/runtime`'s `prelude`, backed by the JDK, for every bundle. Anything a game sees changes the public skill.

**Browser view (`packages/view`).** Built so a Minecraft update costs nothing to maintain. The browser reads everything the assets hold from Mojang's client JAR at runtime: never add block lists, render types, tint tables or anything else per version. What only the game code knows (tints, biomes, block state ids) comes from a real client in the world stream. Baking follows the client classes each module names; after a version change run `models.e2e.ts`: the oracle bundle writes the client's own baked quads for every block state, and the test names each state that bakes differently. Positions and facing follow JOML's float steps, because faces turned by 22.5 or 45 degrees otherwise tip to another direction and brightness. The renderer ports the client's own shaders from the JAR (`terrain.*`, `lightmap.fsh`, `fog.glsl`, `texture_sampling.glsl`), with reversed depth like the client; `scene.e2e.ts` places blocks over RCON, has a client screenshot them (`oracle/scene.ts`, which also reports lightmap, fog, tints and light), draws the same frame in headless Chrome and compares pixels; `.dev/view/scene-diff.png` shows client, browser and difference. The world stream (`src/World.ts`) comes from the camera bundle (`camera/camera.ts`) in a real client, which reports per block which faces show, light, tints and offsets, re-sending every section the client marks to draw again (`ClientHost.onSectionsChanged`); the daemon serves it at `GET /clients/:name/world`, and `world.e2e.ts` checks it end to end. `Terrain` meshes the stream like `ModelBlockRenderer` with `Lighter`, a port of `BlockModelLighter`; `terrain.e2e.ts` compares a build on the launcher world with the client's screenshot (`.dev/view/terrain-diff.png`, inputs kept in `.dev/view/terrain/`). `/watch?client=<name>` in `apps/web` shows a running client live through Vite's `/daemon` proxy.

**CLI and template (`tools/minekube-cli`).** `mk init [--game] [--network]` copies `template/` (the file lists per part in `cli.ts`: `src/` for a game, `network/` for a network, a game when neither flag is given; `gitignore` becomes `.gitignore`, since packing drops that name) and the public skill, takes the SDK packages of those parts (`packages/games`, `packages/network`, always `packages/runtime`): from the checkout packed into the project's `vendor/`, from a release the distribution's tarball URLs (`overrides` points their runtime dependency there too), drops the other part's dependencies from `package.json`, and runs `bun install`. The platform types are no package: the project has `types/paper` and `types/velocity` with only a committed `package.json` (`file:` dependencies), and gets the generated files from the dev servers' runtimes, which write them into their plugin folder at start; `mk dev` copies them in and reinstalls when they changed (`syncTypes` in `packages/vite/src/Install.ts`). `mk init` also writes `vite.config.ts` (bundles named after the directory, a commented target) and takes `packages/vite` as `@minekube/vite`, with `@minekube/network` always packed and in `overrides`, since the plugin reads its schemas. `mk init` copies the dev servers' types if they ran already, from the checkout else those of `bun run types`. Each part has its own `tsconfig.json` extending the root one, since the Paper and Velocity `Java` globals can't share a program; the project's `check` type-checks each file with its folder's. After a dependency change, copy the `bun.lock` a fresh `mk init` writes back into `template/`. The template is a standalone project, outside the root typecheck and tests. Verify it as a user gets it: `mk init` (with `--network`, and `--game --network`, when the network half changed) into the scratchpad, then `bun run check`, `bun test`, `bun --bun vite build` and `mk dev .` there (CI runs the first three). Uninstall the test bundles afterwards by deleting them from `.dev/server/plugins/Minekube/games/` and `.dev/network/velocity/plugins/minekube/bundles/`.

**Example games (`examples/*`).** Write them exactly as a game developer would, following the public skill; they are its proof. Keep at least one recording with `Update` entries per game. If an example needs something the public skill doesn't describe, fix the platform or the skill, not the example.

## Developing a network

What a network developer sees is the public skill's [`references/network.md`](../../../tools/minekube-cli/template/.agents/skills/minekube-games/references/network.md); keep it true. Behind it:

- `mk server --network` runs `.dev/network`: the registry (log in `registry.log`), the relay on 25577 (`relay/relay.log`), Velocity on 127.0.0.1:25578 (`velocity/`, its log in `velocity/logs/latest.log`), `lobby` on 25580 (RCON 25590) and `arena` on 25581 (RCON 25591), Paper with modern forwarding and the Minekube plugin, small heaps. Stop it with Ctrl-C or `end`, or SIGINT to the `mk` process; the Paper servers stop with Velocity.
- `mk dev <project>` builds the project's `velocity` bundles with the `@minekube/network` prelude into `velocity/plugins/minekube/bundles/<name>.js`. The runtime polls that folder every 250 ms and swaps by content revision, so a save shows up within about half a second while players stay connected; a bundle that fails to evaluate is rejected and the old revision keeps running.
- `Network.event(..., { result })` sets the event's result while Velocity waits for the handler (the host listens through `EventTask.withContinuation`), only for events that became a message. `Network.command` builds a Brigadier literal and registers it through `NetworkHost.register`, owned by the revision.
- Two bundles on one proxy that register the same command or decide the same event fight over it: keep one network project installed (`examples/lobby-network` is one).
- Older clients: the backends run ViaVersion and ViaBackwards, not the proxy. Velocity speaks every client's protocol itself (its own packets, the command tree, the network's chat), and on the backend Via sees the server's state for its translation, as its authors recommend. A new client version needs a Velocity build that lists it and a Via release that translates it; bump both pins (`gradle.properties`, `backendPlugins` in `server.ts`) and run `test:matrix` with the new version added to its breakpoints.
- A vanilla client runs no bundles, so in the matrix a driver network bundle (`examples/lobby-network/test/driver`) runs `/server` and `/lobby` as the player; the pinned client types for itself in `lobby-network.e2e.ts`.
- The Paper runtime test runs against a network backend with `MINEKUBE_SERVER=.dev/network/lobby`, so both runtimes can be tested on one dev network without touching the dev server.

## One capability, three surfaces

Every capability a developer or operator gets ships on all three surfaces in the same change: an endpoint of the HTTP API first (`RegistryApi` in `packages/network`, the daemon's `api.ts`, the relay), the `mk` command that calls only that endpoint, and, where it belongs to a project, a field of `minekube()` in `vite.config.ts`, read by the core in `packages/vite` that `vite` and `mk` share. No logic only the CLI has: if `mk` would compute something (a rollback target, an id from its prefix), the registry does it and `mk` passes the request. If one surface comes later, the docs say which. Each surface works the same against the local registry, relay and dev servers as against Minekube's: test it locally first (`deploy.test.ts` is the pattern), and never hard-code Minekube's domains, ports or accounts where a value can be configuration.

A new registry endpoint that needs a new Durable Object method takes two deploys: the method is reachable from the Worker only one deploy later (`apps/registry/AGENTS.md`).

## The public skill

`tools/minekube-cli/template/.agents/skills/minekube-games` is written for a game developer in their own project:

- Paths are the project's (`src/`, `recordings/`), commands are `mk …`. No monorepo paths, Gradle, generator, or runtime internals.
- Where a developer hits a platform gap, the skill says to report it. Fixing it is this repo's job.
- Change it in the same commit as the behavior it describes, and check every claim against the code (runtime messages, options, MCP tool names).

## Verify a platform change end to end

1. `bun run check`, `bun run test`.
2. Runtime or SDK changed: `bun run test:e2e` on the dev server.
3. Behavior a player sees: `mk dev examples/<game>`, then a player-view test (`examples/launcher/launcher.e2e.ts` is the pattern: a client bundle plays, the test drives the client through the daemon API and reads both recordings), or `mk daemon` and `mk client` with a bundle by hand. Read both sessions in the devtools or over MCP (`.mcp.json`).
4. Generator changed: copy `packages/paper`, `packages/velocity`, `packages/minecraft` aside before `bun run types` and diff them after; only what you meant changes. Then restart the dev server and compare its `plugins/Minekube/types` with `packages/paper`.

## Known gaps

- The SDK is not published. A project gets it packed from the checkout at `mk init` and keeps that version; there is no update command yet. The repo is private, so per-commit package URLs (pkg.pr.new) are not available. Switching to npm changes only the template's dependency specifiers.
- A release of the CLI runs the dev server, `mk dev`, `mk init` and the clients, but not the dev network, `mk relay` or `mk registry`: the relay binary and the local registry (workerd) are not in the distribution yet.
- The distribution is a CI artifact (`distribution` in ci.yml); nothing serves it at a public URL yet.
- The first handler calls after a reload exceed 10 ms while the JIT warms up. Warm-up is marked per call label, so a cold path inside an already warm label (a client bundle's first big scan in a "scheduled task") is reported without the warm-up note.
- `packages/minecraft/minecraft.d.ts` is 12 MB and generated only by Gradle: the client runtime does not write its types on a player's machine, since no template part has a client bundle.
- Classes a bundle makes with `Java.extend` run JS on whatever thread calls them; `Callbacks` covers JS functions and objects only.
- 1.21.2 clients (protocol 768, which 1.21.3 shares; only 1.21.2 was tried) are kicked by the 26.3 lobby for an "Invalid move player packet" through ViaVersion 5.12.3 and its latest snapshot; `test:matrix` expects that failure (`broken` in `matrix.e2e.ts`) and turns red once it plays. Not reported upstream yet.
- Vanilla clients in the matrix show their windows: only the client runtime can hide one.
- Client bundles are not recorded yet; the player-view test reads the client's log.
