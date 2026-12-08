# `mk dev` on one path

`mk dev` runs a game the way production does: the local Minekube API, a host that runs instances, and a watch loop that uploads each build as a version. The connector on each instance fetches the version and the runtime swaps it in, as on a deployed server. There is no second install path that copies files into server folders.

This document says what moves where, what gets deleted, and what has to hold before the work is done. It is the plan for the implementation and the checklist for its review.

## Today: two paths

<!-- OUTDATED: `dev.join` is gone: the network is the stack's, and `mk dev` always runs against the local API; a server in a live network is `mk server --join` -->

| | The dev server | The fixed instances |
|---|---|---|
| Started by | `devServer` in `dev.ts`, through `preparedPaper` or `preparedMinestom` in `server.ts` | `devHost` in `host.ts`: the local API, the slot's relay and the process host |
| Gets a build by | `installBundle` (`apps/cli/install-files.ts`) writing into `plugins/Minekube/games` or `minekube/bundles` | `deployToInstances` publishing a version, and the connector fetching it |
| Players join at | `localhost:<server port>` (26069 in slot 5) | `<network>.localhost:<relay port>` (26065 in slot 5) |
| Console | RCON from `rcon.json` in the server folder | RCON from `rcon.json` in the instance folder (Paper); stdin (Minestom) |
| Online mode | online with `dev.join`, offline without | offline, relay on loopback |
| Login server | `--login-server` with `--join`: `asDeployed` gives the joined network `api#login_server` at the local API (`loginServers`); no token file | not supported |

Every build goes both ways at once: `installBuilt` writes the file, then `onBuilt` publishes it. The proxy (`mk server --network`, Velocity in `network/velocity`) and the clients (`clients/<name>/minekube/bundles`) get folder installs only.

## Measured: save to swap

Slot 5, `tui-game` (one Paper game bundle, 910 KB), `mk dev --plain` with the dev server and the fixed instance `main` running side by side. Measured 2026-12-07 around 18:08 Berlin. The times are when each line reached `mk dev`'s output, counted from the build's `installed` line, so they leave out the build itself.

| Save | Dev server (direct install) | `main` (API, then connector) | `Deployed` after `installed` |
|---|---|---|---|
| 1 | +897 ms | +574 ms | n/a (first deploy) |
| 2 | +539 ms | +539 ms | 20 ms |
| 3 | +857 ms | +556 ms | 20 ms |
| 4 | +658 ms | +658 ms | 22 ms |
| 5 | +601 ms | +649 ms | 54 ms |

- The API path is as fast as the direct install: from -301 ms to +48 ms against it, inside the 300 ms budget on every save. Publishing a version takes 20-54 ms. The connector fetches it 140-340 ms after that.
- Save to build (Rolldown in watch mode) took 385 ms to 7.1 s across the six saves, and it is the same on both paths. That is where save-to-swap time goes, not the install.
- Both runtimes report the swap itself at 518-897 ms ("swapped in tui-game … in N ms"), most of it loading the bundle.

So the single path needs no faster transport. The watch loop stays as it is (one fiber, the newest build per bundle, never blocking the next save) and only loses its folder install.

## The single path

```
mk dev (one process per slot)
├─ the local API (workerd)           api.<project>.localhost, else http://127.0.0.1:<api port>
├─ the slot's relay                  <network>.localhost:<relay port>: the one join address
├─ the process host (Host)           runs every instance as a child: main, proxy, ...
├─ the daemon                        the clients, and the client bundles they get
├─ the devtools                      devtools.<project>.localhost
└─ the watch loop                    each build → a version (servers) or the daemon (clients)
```

- **Host.** `mk dev` runs the process host through the same `Host` interface `mk daemon --host` uses (`packages/hosts/host/src/Host.ts`). Docker and Kubernetes hosts plug in the same way later. `devHost` becomes the only way `mk dev` starts a server.
- **`main` is the dev server.** A project that names no `instances` gets one: `main`, on the platform `mk server` would pick, with the project's platform version. A project that names instances gets exactly those. `ensureFixed` creates them at the API as `mk deploy` does.
- **The network** is `dev.join` if set (the hub's `play`), else `dev`. The host is granted that network at the local API. A remote API stays a `mk deploy` matter: `mk dev` always runs against the slot's local API.
<!-- OUTDATED: `dev.join` is gone; `mk dev` is `alchemy dev` on the stack, whose Network resource names the network -->
- **Builds.** Server bundles (Paper, Minestom, Velocity) go up as versions through `admin.publish`, as `deployToInstances` does today. Client bundles go to the daemon (below).
- **Proxy.** Velocity becomes a platform of the process host. A project with Velocity bundles gets an instance `proxy` in front of its servers, and its bundles go up as versions like any other. `mk dev` stops using `mk server --network`'s folders. `mk server --network` itself stays a separate command until it has its own plan.
- **Clients.** The daemon keeps the session's newest client bundles and installs them into every client, those that exist and those made later (`clients.create` already takes `bundles`). This fixes pain point 3. `mk dev` puts each client build to the daemon instead of writing into `clients/*/minekube/bundles`.

### Instance options through the API

What `preparedPaper` and `preparedMinestom` set for the dev server becomes part of the instance spec. The API stores it and the host applies it. Options that widen trust are the host's to grant: an API caller must never be able to switch a production host to offline mode or accept the EULA for its operator.

| Option | Where it lives | Who decides |
|---|---|---|
| Loopback binds (`server-ip` 127.0.0.1, RCON on loopback) | the process host, always | host |
| Offline mode | host option `offlineMode`, only with a relay on loopback | host |
| EULA | host option `eula`, from `mk eula accept` or `--accept-eula` | host |
| Developer as operator ("dev ops") | spec `development.operators`: the account `mk` is logged in as at the project's API (`developmentOf`) | spec, granted by a dev host, in offline mode only while the relay listens on loopback |
| Login server | spec `development.loginServer`; the host gives its network `api#login_server` at the local API (`loginServers`, as the API's admin) | spec, granted only by the local API's own host, in offline mode only while the relay listens on loopback |
| Console | spec `development.console`: RCON (Paper) or stdin (Minestom) | spec, granted by a dev host |
| MOTD | `DevelopmentGrant.motd`: `<project> · <git branch>` (`projectMotd`) of the project `mk dev` runs, for its development instances; Paper and the Minestom runtime read it from `server.properties` | the dev host, not the spec, so a branch is no new generation |

Only `mk dev`'s host is a dev host (`ProcessHostOptions.development`, decided by `granted` in `host.ts`); every other, `mk daemon --host` and the Kubernetes host included, ignores `development` and says so once per generation, and `mk dev` warns when `mk daemon --host` runs the dev network in its place (another `mk dev` on the slot holds the instances as a dev host, which `.host.pid` says, so it only says so). `MINEKUBE_DEV=0` makes `mk dev` ask for none. `development` is on neither the CLI nor the stack: `mk dev` fills it and only its host grants it. A change of `development` (a login as another account) is a new spec, so a new generation. This changes the API's instance schema (`apps/platform/api`), so it gets an independent review before it lands.

### Slots

- One `mk dev` process owns a slot: the API, relay, host, servers and daemon are its children, and it stops all of them (graceful, a second Ctrl-C forces, a third exits at once, as now).
- `--slot` stays. Without it and without `MINEKUBE_DEV_SLOT` or `dev.slot`, `mk dev` picks the first free slot: one whose API and relay ports are free and whose pid files name no live owner. It says which: "mk dev runs in slot 5". Pain point 8.
<!-- OUTDATED: `dev.slot` in the config is gone; only `--slot` and `MINEKUBE_DEV_SLOT` remain -->
- Per slot there is one join address: the relay's. `<network>.localhost:<relay port>` reaches the network's default route; `<instance>.<network>.localhost` reaches one instance by the network's routes.

### The full-screen view, the lines and the console

- The dashboard's server rows and the line prefixes are instances: `main`, `proxy`, then any named ones. "server" and "dev server" go away as sources.
- The `/` console targets an instance. `consoleSend` already sends to `dev/<name>` by its `rcon.json`; the default target becomes `main`. Minestom instances get the console over the host's stdin pipe, which `supervise` already holds.
- `r` reloads by publishing the newest builds again. `d` deploys to the project's targets as now.
<!-- OUTDATED: `d` and `v` are gone from the view; deploying is `mk deploy`, and `r` too -->
- `mk server exec` stays the way agents run commands. The console mode is for people only.

### Stopping a server that has not started

A Paper server stopped while it loads its world never exits by `stop` or by a signal: today the host waits the full 60 s, then kills it ("main stopped (61.5 s)"). A server that has not logged its ready line has no world worth saving, so it gets 5 s and is then killed.

- The ready line, per platform: Paper `Done (`, Minestom `listens on <host>:<port>` (`Minekube.kt`).
- `supervise` (host) already reads the server's output. It records the ready line, and the stop uses `within: ready ? 60 s : 5 s`.
- It says which: "main stopped before it was ready (5.0 s)".

### Addresses from one place

Every address `mk` prints comes from one module, `addresses.ts`, built on `addressesOf(slot)`:

- `joinAddress({ network, api })`: `<network>.<domain>`, with the slot relay's port at a local API (`addressOf` in `next.ts` today, from 9e4e3a3). `mk dev`, `mk deploy`, `mk start`, `mk network create` and the `y` key use it.
- `localJoin(port)` and `localUrl(port)`: a server or relay on this machine, and a loopback HTTP service as commands reach it.
- `namedUrls` (`portless.ts`): the URLs people open for the devtools, the API and the daemon, through portless, else `localUrl`.
- `describeJoins` and the "Join localhost:26069" lines go away with the dev server. There is one join address per slot, so pain point 7 goes too.

### portless for the HTTP services

[portless](https://portless.sh) (Vercel Labs, Apache-2.0) gives local HTTP services stable names: `https://devtools.tui-game.localhost`. Minecraft's TCP can't go through it. The relay keeps routing players by hostname.

**Decision: a pinned dependency (`portless@0.19.0`) in `@minekube/cli`. Routes go through its `RouteStore` with `mk dev`'s pid as their owner. `mk dev` starts the proxy when none runs. It never runs `sudo` and never runs `portless trust`.**

Why a dependency and not detect-if-installed:

- `mk` ships as a Bun package, and the proxy runs under Bun alone. Probed with Node off `PATH` on a scratch state dir: HTTPS/2, a route registered and served (200), then removed (404).
- A route owned by `mk dev`'s pid dies with it, even after `kill -9`. `portless alias` routes belong to pid 0 and stay until someone runs `alias --remove`.
- On this machine `portless` is not on `PATH`, yet `~/.portless` holds a trusted CA from earlier use. Detect-if-installed would do nothing here.
- The library API changed between 0.15 (`addRoute`) and 0.19 (`register`), so it is pinned exactly and a test covers the calls `mk` makes.

How it runs:

- **For a person at a terminal only.** In plain mode, for agents, pipes, CI and tests, the services keep their loopback URLs and no proxy starts. The test suite and `host.e2e.ts` also run with `PORTLESS=0`.
- **A running proxy is used.** It is found as portless finds it: a HEAD request to the port in `proxy.port` (443 without one, as portless's own proxy started with sudo), over HTTPS when `proxy.tls` is there, whose answer says `X-Portless: 1`. Pid files decide nothing: root's proxy is another user's process, and one from before a reboot is gone. The user's own proxy on 443 is the best case: HTTPS without a port.
- **Never beyond this machine.** A proxy in LAN mode (`proxy.lan`), bound to every interface, or unprivileged (`proxy.unprivileged`, which binds every interface where loopback needs root) gets no routes: the services have no login.
- **Otherwise `mk dev` starts it**, detached, so it outlives `mk dev` and other worktrees share it, as portless intends. `bunx portless proxy stop` stops it.
  - It serves HTTPS only when portless's CA is trusted already: `security verify-cert` on macOS, the distro's CA bundle on Linux. Otherwise it serves plain HTTP on the same names.
  - The port is `PORTLESS_PORT` if set. Otherwise it is portless's default (443, or 80 for HTTP) when this user may bind it on loopback, else 8443 (or 8080). On macOS and Linux a port below 1024 needs root on loopback, so in practice it is 8443 or 8080.
  - It runs with `PORTLESS_UNPRIVILEGED=0` and `PORTLESS_LAN=0`, so a marker an earlier proxy saved cannot make it bind every interface: it listens on 127.0.0.1 and ::1. It runs with `PORTLESS_SYNC_HOSTS=0` too, so it never edits the hosts file; `*.localhost` resolves to loopback in browsers anyway.
- **Names.** `mk dev` registers `devtools`, `api` and `daemon` under `<service>.<project>.localhost`. In a linked worktree it puts portless's label in front: the branch's last segment, or the folder on a detached HEAD. If another live process owns a name (two slots of one checkout), that service keeps its loopback URL and `mk dev` says why once.
- **Never a frozen terminal.** portless's `RouteStore` waits for its lock with `Atomics.wait`, up to 15 s. `mk` writes routes in a child process (`portless-routes.ts`) and kills it after 1 s, and the service then keeps its loopback URL. Starting the proxy is waited for 3 s at most.
- **Printed.** The URLs are in the session (`urls`), so the lines and the `t` key show and open the named devtools. The dashboard keeps the API's loopback URL, the one to paste into `--api`. There is never a hint the user must act on.
- **A fresh machine** needs nothing. Trusting the CA once (`bunx portless trust`, which asks for the user's password) turns the names into HTTPS from the next start of the proxy.
- **Self-hostable.** The services listen on 127.0.0.1 as before. Commands, agents and the `.mcp.json` of a project use the loopback URLs, and `PORTLESS=0` leaves portless out.

### MOTD: project · branch

Each development instance `mk dev` runs answers server-list pings with `<project> · <git branch>`, which its host gives (`DevelopmentGrant.motd`), as of when `mk dev` started. Paper sets it in `server.properties`, and the Minestom runtime answers pings with it, before a game's own ping listener. A future "Dev Servers" client bundle, not part of this work, can then list every slot running on the machine by its one join address.

### Open: mk's environment reaches game code

Every host spawns its servers with `extendEnv: true` (`supervise` in `host.ts`): the variables `granted` sets are overwritten, but the rest of mk's environment reaches the server and its game code. For `mk dev` that is the developer's own shell, but on `mk daemon --host` it is whatever the daemon runs with, credentials included. A host should pass an allowlist (`PATH`, `HOME`, locale, `JAVA_*` it sets itself) and nothing else.

## What gets deleted

- `dev.ts`:
  - `devServer`, `devServerPlatform`, `devServerAccepted`;
  - `installGame`, `installMinestomBundle`, `installProxyBundle`, `installFolder`;
  - `describeJoins`;
  - the `--server`, `--minestom` and `--proxy` flags and `DevTargets`;
  - `defaultServer`, `defaultMinestom` and `defaultProxy` as `mk dev` uses them;
  - the dev server's log tail and `swapLine`'s file-install form.
- `server.ts`: `preparedPaper`'s and `preparedMinestom`'s use by `mk dev`. They stay for `mk server` until it gets its own plan.
- `apps/cli/install-files.ts`: `installBundle` and `folders`, and `DevServers`.
- `packages/sdk/alchemy/src/DevSlot.ts`: `server` and `network` in `addressesOf`, and `server`, `minestom` and `network` in `directoriesOf`, once `mk server` and `mk client` no longer use them.
- Docs: `apps/platform/website/src/content/docs/games/local-development/dev-server.mdx` is rewritten around instances.

## The hub's dev flow, before and after

Before (`apps/networks/hub/AGENTS.md`):

- To play: `bun run dev`. This is `mk dev` with `dev.join: play`, Minestom in online mode, and the hub as the login server. Join at `play.localhost:25765`.
<!-- OUTDATED: `dev.join: play` is gone; the hub's own `alchemy.run.ts` declares the network and the server -->
- To test with bots: four processes. `mk server --platform minestom --login-server`, `mk dev apps/networks/hub`, `mk daemon`, `mk client --name Bot`.

After:

- `bun run dev` (`mk dev .`) picks a free slot and runs the hub as the instance `main` in `play` at the local API. The instance is offline behind the loopback relay, with `development.loginServer`.
- A launcher and bots join the same address, `play.localhost:<relay port>`, in the same session. The `c` key or `mk client --name Bot` adds a bot.
- `test/hub.e2e.ts` starts its own `mk dev --slot auto`, joins one bot with a name of its own, and stops it all.
- `JAVA_TOOL_OPTIONS` moves into the instance spec as `jvmOptions`, the way `infra/src/Hub.ts` sets it.

Online-mode identity is the one thing this gives up. Behind the loopback relay every player has the offline UUID of their name, as on today's private dev server. The developer is still an operator by that UUID.

## Acceptance

Each point is checked by running the hub's dev flow on this build (dogfood), not only by tests.

<!-- OUTDATED: `dev.join` is gone; the stack declares the network -->

<!-- OUTDATED: `dev.join` is gone; the stack's server runs on its own platform -->

| # | Pain point | Done when |
|---|---|---|
| 1 | Two setups: online `dev.join`, or four offline processes | one `mk dev`; launcher and bots join the same address |
| 2 | Minestom starts no server without `dev.join` | `main` runs on the project's platform, Minestom included |
| 3 | A client bundle built before its client exists is never installed | the daemon installs the newest client bundles into each new client |
| 4 | A comment-only edit doesn't reload | an identical build prints "tui-game unchanged"; any other build is published |
| 5 | Two install paths | one: versions through the API, swapped in by the connector |
| 6 | `deploy` takes the working tree | `mk deploy` records the commit (with `-dirty`) in the version and prints it |
| 7 | Two addresses | one join address per slot, from `addresses.ts` |
| 8 | Manual slots | a free slot picked and named; everything started stops with `mk dev` |
| 9 | Login-server wiring through env vars | `development.loginServer` in the spec; the host does the wiring |
| 10 | No screenshot command | `mk client screenshot <name> [--at x y z] [--look yaw pitch]` through the daemon |
| 11 | The e2e test needs the server running and clashes on the client name | the test starts its own slot and names its own client |
| 12 | A fresh worktree needs `bun install` and the types first | `mk dev` runs `bun install` when `node_modules` is missing, then `mk types` as now |

The Must list: one process per slot (API, relay, host, server, daemon); one install path, through the API and the connector; online and offline (bot) players in the same session; client bundles installed when their client appears; a reload on any change; screenshots built in.

## Order of work

Each step lands on its own, with the full gate:

1. The starting-server stop (5 s grace without the ready line), in the host and in `mk server`.
2. `addresses.ts`, with every printed address and URL moved onto it.
3. `development` in the instance spec, and its grants in the process host (independent review).
4. `main` instead of the dev server. The watch loop only publishes, and the folder installs are deleted. Unchanged builds are reported.
5. Client bundles through the daemon.
6. Velocity as a host platform, and `proxy` as an instance.
7. portless routes. The MOTD.
8. Picking a free slot automatically. `bun install` in a fresh worktree. `mk deploy` records the commit.
9. `mk client screenshot`.
10. The hub's flow migrated, and `apps/networks/hub/AGENTS.md` and the docs rewritten, checked against the table above.
