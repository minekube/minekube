<div align="center">

# Minekube

**Program Minecraft servers and networks in TypeScript, against their real API, while players stay connected.**

[![CI](https://github.com/minekube/minekube/actions/workflows/ci.yml/badge.svg)](https://github.com/minekube/minekube/actions/workflows/ci.yml)
[![Client versions](https://github.com/minekube/minekube/actions/workflows/matrix.yml/badge.svg)](https://github.com/minekube/minekube/actions/workflows/matrix.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-35efd0.svg)](LICENSE)

</div>

Minekube runs your [Effect](https://effect.website) code inside Paper and Velocity, typed from the server's own jars. You save a file, and the running server swaps the code within a tick: no restart, no reconnect. Through Minekube's relays every server and proxy gets a hostname, `<network>.g.minekube.net`, even at home behind NAT and without opening a port.

```ts
// A proxy bundle's rule: /lobby and every kick send a player back to the lobby.
// Plain Effect, no Java in sight, so it is tested and replayed in Bun.
update: {
  AskedForLobby: ($, { player, from }) =>
    from === $.model.lobby
      ? $.run(Tell.make({ player, text: "You are already in the lobby." }))
      : $.run(Tell.make({ player, text: "Sending you to the lobby." }), Connect.make({ player, server: $.model.lobby })),
}
```

From [`examples/lobby`](examples/lobby/proxy/Lobby.ts). The proxy half binds `Tell` and `Connect` to Velocity's API, which the runtime types from the Velocity jar it runs on.

## What is in here

- **Games on Paper:** `@minekube/paper` and the Paper runtime host game bundles in GraalJS and swap them live. Every class of the Paper API is typed from its jar, with no wrapper in between.
- **Proxies on Velocity:** `@minekube/velocity` and the Velocity runtime do the same for proxy bundles: routing, `/lobby`, queues, what happens after a kick. The client version matrix plays every official client from 1.20.6 to 26.3 against it, every night.
- **Reach without open ports:** a connector inside each server dials out to Minekube's relays over [iroh](https://iroh.computer). A player types `<network>.g.minekube.net` and the relay passes the connection through.
- **Identity, not shared secrets:** every network is an OpenID Connect issuer. Servers join a network with a token from their own platform, such as a Kubernetes service account, by trust rules the network sets. Nothing in Minekube holds a lasting token.
- **Clients and bots:** a Fabric client runtime and `@minekube/client` drive real Minecraft clients, for tests, recordings and players that are programs.
- **Agents:** the Effect UI devtools show a game's messages and state, live or from a recording, to people and to agents over MCP.

## How it fits together

```mermaid
flowchart LR
  player([Minecraft client]) -- "mynetwork.g.minekube.net" --> relay[Relay]
  relay -- iroh --> velocity["Velocity + connector<br/>runtime: your proxy bundles"]
  velocity -- iroh --> paper["Paper + connector<br/>runtime: your game code"]
  relay -. routes .-> api[("Minekube API<br/>Cloudflare Worker")]
  velocity -. joins .-> api
  paper -. joins .-> api
```

The **Minekube API** knows, in its registry, which servers belong to which network and lets them in by a code you claim or a token an OIDC rule covers (`mk oidc`, `mk access`). The **relay** reads the host a player typed and forwards the connection to that network's entry server; the connector inside the server takes it, so nothing runs next to the server. The **runtime** in Paper and Velocity runs your bundle and swaps it on save.

## Try it

Needs [Bun](https://bun.sh) 1.4.4, [mise](https://mise.jdx.dev) for the pinned GraalVM JDK, Rust 1.96 for the relay and connector, and a Minecraft 26.3 client.

```sh
bun install --frozen-lockfile
mise exec -- bun run types                                         # Paper, Minestom, Velocity and Minecraft types, from their jars
mise exec -- bun apps/cli/cli.ts server --accept-eula   # Paper on localhost:25569; keep it running
bun apps/cli/cli.ts dev examples/launcher                # rebuilds and swaps the game on every save
```

Join `localhost:25569`, right-click the sign next to spawn, then edit [`examples/launcher/src/game.ts`](examples/launcher/src/game.ts) and save. Open `http://127.0.0.1:4774` for the devtools.

A whole network, with the local Minekube API and relay in front of Velocity and two Paper servers:

```sh
mise exec -- bun apps/cli/cli.ts server --network --accept-eula
bun apps/cli/cli.ts dev examples/lobby
```

Join `localhost:25577` and type `/lobby`. `mk init` and `mk init --proxy` start a project of your own; the [CLI's README](apps/cli/README.md) covers every command. Without this repository, `curl -fsSL https://minekube.com/install | bash` (Windows: `powershell -c "irm https://minekube.com/install.ps1 | iex"`) installs Bun if it is missing and `mk` from the newest GitHub Release; it downloads Java, Paper and the runtimes of its own build.

## Status

Games and networks run locally end to end: `mk server --network` starts the Minekube API, a relay, Velocity and two Paper servers, and the client matrix plays them nightly. Production runs the Minekube API at `api.minekube.com`, networks at `<network>.g.minekube.net`, and the hub at `play.g.minekube.net`: a network like anyone's, Minestom running [`apps/networks/hub`](apps/networks/hub) on the public SDK, joined by its Kubernetes service account. Staging (`api.staging.minekube.com`, `play.staging.minekube.net`) gets every change first. Every build of `main` that passes CI is a GitHub Release of `mk`. [`tasks.md`](tasks.md) has the plan.

## Repository

| Path | What it is |
|---|---|
| [`apps/runtimes/paper`](apps/runtimes/paper), [`apps/runtimes/minestom`](apps/runtimes/minestom), [`apps/runtimes/velocity`](apps/runtimes/velocity), [`apps/runtimes/fabric`](apps/runtimes/fabric) | The runtimes inside Paper, Minestom, Velocity and the Fabric client (Kotlin, GraalJS), on [`apps/runtimes/core`](apps/runtimes/core) |
| [`apps/platform/api`](apps/platform/api) | The Minekube API, a Cloudflare Worker with Durable Objects (the registry of networks and instances among them), in Effect |
| [`apps/platform/relay`](apps/platform/relay) | The relay (Rust): Minecraft in, iroh out, with its own Let's Encrypt certificate |
| [`apps/networks/hub`](apps/networks/hub) | The Minekube hub, a game on the public SDK |
| [`apps/platform/web`](apps/platform/web) | The web app with the live view of a world |
| [`packages/sdk/paper`](packages/sdk/paper), [`packages/sdk/minestom`](packages/sdk/minestom), [`packages/sdk/velocity`](packages/sdk/velocity), [`packages/sdk/client`](packages/sdk/client) | The SDKs, one per platform: `@minekube/paper`, `@minekube/minestom`, `@minekube/velocity`, `@minekube/client` |
| [`packages/hosts/host`](packages/hosts/host), [`packages/hosts/kubernetes`](packages/hosts/kubernetes) | Hosts of managed instances: the SDK, and Cloud Games' host on Kubernetes |
| [`apps/platform/website`](apps/platform/website) | minekube.com: the product docs, blog and changelog |
| [`packages/platform/network`](packages/platform/network) | `@minekube/network`: the registry's messages, the Minekube API, label selectors |
| [`packages/connect/connector`](packages/connect/connector), [`packages/connect/connect-wire`](packages/connect/connect-wire) | The connector (Rust) inside every server, and the wire it shares with the relay and the Minekube API |
| [`packages/sdk/view`](packages/sdk/view) | Renders a Minecraft world in the browser, from recordings or live |
| [`apps/cli`](apps/cli) | `mk`: dev servers, live install, projects, the local Minekube API and relay |
| [`examples`](examples) | Games and a proxy bundle, each a complete project |
| [`infra`](infra) | Every deployment, declared with [Alchemy](https://alchemy.run): staging and prod |

The design documents in [`docs`](docs) are in German: start with the [vision](docs/minekube-games.md), the [networks](docs/network.md) and the [runtime](docs/runtime.md).

## Develop

```sh
bun run check      # types and lint
bun run test       # unit tests, game rules, recorded sessions, and the Rust workspace
bun run test:e2e   # runtime guarantees, against the running dev server
```

`cargo clippy --workspace --all-targets -- -D warnings` holds the Rust side to the same bar. [`AGENTS.md`](AGENTS.md) has the conventions, for people and coding agents alike.

## Related

[Gate](https://github.com/minekube/gate), the Minecraft proxy in Go, and [Connect](https://github.com/minekube/connect) live in their own repositories.

## License

MIT, see [LICENSE](LICENSE). The Paper, Velocity and Minecraft types are not part of this repository: each machine generates them from those projects' jars.
