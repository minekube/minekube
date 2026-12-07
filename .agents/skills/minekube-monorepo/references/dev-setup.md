# The local dev setup

What each `mk` command does is in [the CLI's README](../../../../tools/minekube-cli/README.md) and `mk <command> --help`. This is what an agent in the checkout needs beyond that.

## From the checkout

- `mk` is `bun tools/minekube-cli/cli.ts` (or `mk` after `bun link --cwd tools/minekube-cli`). From the checkout it builds the runtimes with Gradle and the relay with Cargo, reads the pins from the repo (`gradle.properties`, `mise.toml`), runs `java` from the PATH, and keeps its state in `.dev`, its Minekube home (`MINEKUBE_HOME` moves it). Run Java through mise: `mise exec -- mk server`.
- After a fresh clone, generate the platform types before anything type-checks: `mise exec -- bun run types` (Gradle's `generateTypes` of the four runtimes into `packages/*-types`, then `bun run sync` of the website for Astro's content types).
- A runtime alone: `./gradlew jar generateTypes` in `apps/paper-runtime` or `apps/velocity-runtime`, `./gradlew jar test generateTypes` in `apps/minestom-runtime` (its test runs the connector against a real relay), `./gradlew build generateTypes` in `apps/fabric-runtime`. Use the mise Java (GraalVM).

## Dev servers, one setup per slot

- `mise exec -- mk server` runs the local server of slot 0, the developer's own, Paper in `.dev/server`; `mk server --platform minestom` runs Minestom in `.dev/minestom` on the same port instead (picked by itself in a project whose bundles are all Minestom's). Before starting one, check whether its port (25569) is listening and reuse it. An agent that needs a server of its own, next to the developer's, takes a free slot (`--slot <n>`: every port + 100 per slot, its own directories) with its own `MINEKUBE_HOME`, and stops only the processes it started, by PID.
- `mk dev examples/<game>` installs every bundle the project's `vite.config.ts` names where its platform runs (`paper` on the dev server, `minestom` on the Minestom server, `velocity` on the dev proxy, `client` in the daemon's clients) and again on every save; Rolldown watches the SDK sources too.
- `mk dev` prints each part's lines with its source in front (`build`, `server`, each instance by name, `api`, `relay`, `host`, `dev`; `tools/minekube-cli/lines.ts`), the instances' and the dev server's logs among them. An agent gets them plain, without the bar of keys a person has (`audience.ts`); stop it with one SIGINT and wait for `Stopped what mk dev started.`, as a second one kills the servers before they save. The console (`/`) and the editor (`e`) are a person's; agents use `mk server exec`. `--tui` is the full-screen dashboard (`dashboard.ts`). Doc snapshots of the lines come from `screenOf` in `lines.ts`, which draws a fixed list of events at a fixed width.
- Restart only for a new runtime jar or a `server.properties` change, and say so first. Uninstall test bundles by deleting them from `.dev/server/plugins/Minekube/games/` and `.dev/network/velocity/plugins/minekube/bundles/`.
- Every port and directory comes from `packages/vite/src/DevSlot.ts`: the server 25569 (RCON 25575, password in `server.properties`), devtools 4774 (MCP at `/mcp`, `.mcp.json`), daemon 4775, API 4776, `mk relay` 25565, and the dev network below.

## The dev network

`mise exec -- mk server --network` runs `.dev/network` next to the dev server: the Minekube API in workerd (log in `api.log`), the relay on 25577 where players join (`relay/relay.log`), Velocity on 127.0.0.1:25578 with the Velocity runtime (`velocity/`, log in `velocity/logs/latest.log`), in front of `lobby` (25580, RCON 25590) and `arena` (25581, RCON 25591): Paper with modern forwarding, the Minekube plugin, ViaVersion and ViaBackwards, small heaps, each reachable only through its connector. Stop it with Ctrl-C or `end`, or SIGINT to the `mk` process; the Paper servers stop with Velocity. Memory is tight with both setups and a client running: stop the network when done.

- `mk dev <project>` builds the project's `velocity` bundles into `velocity/plugins/minekube/bundles/<name>.js`. The runtime polls that folder every 250 ms and swaps by content revision, so a save shows within about half a second with players connected; a bundle that fails to evaluate is rejected and the old revision keeps running.
- Two bundles on one proxy that register the same command or decide the same event fight over it: keep one project with proxy bundles installed (`examples/lobby` is one).
- Every dev player comes from 127.0.0.1, so the dev network's Velocity has no login limit per address (`login-ratelimit = 0`); with Velocity's default, a second player within 3 s was turned away without a line in any log.
- The relay warns when an instance has not answered a player within 10 s of the player's first bytes past the handshake, the connector when the platform has not. At info the relay logs only joins that end abnormally and a count each minute; `MINEKUBE_RELAY_LOG=info,relay=debug` shows every join.
- Older clients: the backends run ViaVersion and ViaBackwards, not the proxy, as their authors recommend. A new client version needs a Velocity build that lists it and a Via release that translates it: bump both pins (`apps/velocity-runtime/gradle.properties`, `backendPlugins` in `tools/minekube-cli/server.ts`) and run `bun run test:matrix` with the version added to its breakpoints.
- The Paper runtime test runs against a network backend with `MINEKUBE_SERVER=.dev/network/lobby`, so both runtimes are tested on one dev network without touching the dev server.

## A second dev setup

Next to someone else's (an agent's, a test's), set `MINEKUBE_DEV_SLOT=N` (1 to 99): every port moves by N×100, the API keeps its own state, and its directories in the Minekube home end in `-N` (`server-N`, `network-N`, `clients-N`), so it shares the downloads and never a server. Run the e2e tests with the same variable. A value outside 0 to 99 fails before any port is used.

## Clients

`mk daemon` runs clients behind an `HttpApi` (`tools/minekube-cli/api.ts`; OpenAPI at `/openapi.json`, reference at `/docs`); `mk client [--name Bot] [--show-window]` starts one that joins the dev server as an offline player, window hidden, its bundles in `.dev/clients/<name>/minekube/bundles`. `--minecraft <version>` runs that version as Mojang ships it (no runtime, no bundles, window shown). `--account <name or uuid>` plays as a Microsoft account Prism Launcher has signed in (`mk client accounts` lists them, never a token), so a client joins online-mode servers such as staging's hub: the daemon reads the token from Prism's `accounts.json` (`PRISMLAUNCHER_DATA_DIR`, else its data folder; `tools/minekube-cli/prism.ts`), read only, and gives it to the client on standard input through `minekube-client-launch.jar`, never its command line. An expired token fails with "open Prism Launcher once to refresh <name>". Tests use fake `accounts.json` fixtures only; a real account only in a manual check the user allowed. `mk share <client> --relay <url>` publishes a client's world stream to the web tools' Worker (`infra`, `games.minekube.com`), with `MINEKUBE_PUBLISH_KEY`. `mk daemon --host` also runs a network's managed instances as processes (`packages/host/AGENTS.md`).
