<div align="center">

<img src=".github/assets/logo.svg" width="88" alt="Minekube">

# Minekube

**Everything web development gave developers, for games.**<br>
An open toolkit for games, mods, clients and whole platforms, starting with Minecraft. Everything around a game is code: TypeScript with Effect as fast, typed glue, next to the Java plugins and the platform's own API. Built from first principles: primitives, not opinions.

[What we stand for](#what-we-stand-for) · [The web, for games](#the-web-for-games) · [Code is the glue](#code-is-the-glue) · [What you can build](#what-you-can-build) · [How a player gets in](#how-a-player-gets-in) · [Start small, outgrow us](#start-small-outgrow-us) · [Architecture](#an-architecture-you-can-run)

[![License: MIT](https://img.shields.io/badge/license-MIT-35efd0.svg)](LICENSE)

</div>

> [!NOTE]
> Minekube is being rebuilt from [its architecture](#an-architecture-you-can-run), block by block. The previous tree ran games end to end and is what the rebuild learns from. The code below shows the shape the SDKs are taking.

## What we stand for

Minekube is a **commons, not a gatekeeper**. It gives everyone the hard parts that nobody should have to build alone: reaching a server by name, identity, permissions, hosting, live code, and seeing what happens. Then it steps aside. It picks no genre, no host, no isolation and no routing for you; those are your code and your choice.

- **Build your own platform with it,** with your own rules, your own hosts, and your own edges, or fork all of it. It is MIT.
- **Or start on what Minekube runs,** with names, edges and a hub for those who are small or just getting started, and **outgrow it** without asking, paying or migrating. Your keys, your domain and your code were yours from the first day.
- **Minekube's own deployment is one among equals.** Our hub and our features are built on the same public SDKs as yours. A gap we hit gets closed for everyone, and nothing we run has power over what you run.

## The web, for games

The web became the easiest place to build because of a few ideas: addresses anyone can type, code the server sends and the browser runs safely, instant reloads, types, tests, deploys you can roll back, and tools to see what happens. Minekube brings each of them to games.

| On the web | In Minekube |
|---|---|
| A URL anyone can type | Your domain, typed into a plain Minecraft client |
| JavaScript a page sends to the browser | Client bundles a server offers its players' clients, synced with the server, each with only the permissions it was given |
| Browser extensions | Player bundles: a player's own tools (party HUD, friends, cosmetics) that travel with them |
| Hot module reload | Save, and the running server swaps the code while players stay |
| Types for every browser API | Types generated from Paper's, Minestom's, Velocity's and the client's own jars |
| CDNs and edges | Edges anywhere that route by name and never read what players type |
| APIs and SaaS | Services at HTTPS URLs, and features you subscribe to that arrive on your servers as bundles |
| Deploys, previews and rollbacks | Releases by content hash, a canary on one server, a rollback in one step |
| Headless browsers for tests and scraping | Hosted Minecraft clients, many at once, for tests, bots and cameras |
| DevTools and observability | Every message and state, live or recorded, for people and agents; OpenTelemetry from edge to bundle |
| Watching in a browser tab | Live view and recordings of a world, rendered in the browser from Mojang's own assets |

## Code is the glue

Minekube is not only a way to write games in TypeScript. It makes **everything around a server programmable**, and TypeScript with Effect is the glue: typed, tested, reloaded in a moment, and fast.

```ts
// setup.ts: the server itself as code. It runs first in its instance and owns the server's lifecycle:
// starting is acquiring, stopping (and saving the world) is releasing.
export default PaperServer.setup(Effect.gen(function* () {
  const server = yield* PaperServer.Files
  yield* server.plugin("LuckPerms")                       // Java plugins are welcome
  yield* server.properties({ "view-distance": 8, "level-type": "minecraft:flat" })
}))
```

| What | Where it runs | When it applies |
|---|---|---|
| **The server's setup:** version, plugins, settings, JVM, lifecycle | first in the server's instance | at start |
| **A bundle's bootstrap:** registries, dimensions, datapacks, through the platform's own bootstrap API | in the server, before it starts | at start |
| **A bundle's main:** game rules, commands, events, matches | in the server, on its thread | live, swapped on save |
| **A router:** where a connection goes | beside a node, or on Workers | per connection |
| **A host:** which instances run where, isolated how | on your machine, cluster or provider | always |
| **A service:** friends, parties, matchmaking, storage | at an HTTPS URL | always |

One language, one set of tools, from the plugin a server installs to the player that tests it.

## What you can build

- **Servers as code:** the version, the plugins, the settings and the lifecycle of every server, declared, reviewed and rolled out like any other code.
- **Server-side games** on Paper or Minestom: minigames, an SMP that grows a plugin at a time, a server with a hundred arenas.
- **Client mods that come with the server,** the way a page brings its scripts, and the player's own tools that come with the player.
- **Routing and networks:** a router that only answers where a connection goes, a lobby that passes players on by transfer, or a Velocity proxy that holds them.
- **Services** that other games call or subscribe to: friends, parties, matchmaking, storage, on a node or on Cloudflare Workers.
- **Players that are programs:** test players in CI, bots and AI players, cameras that film a world for the browser.
- **Hosts and whole platforms:** a host on your machine, your cluster or a provider's API, your own edges, or the entire stack.

## Write the game

```ts
// A duel. Its world comes from an asset and is gone when the match ends: a match is
// an Effect Scope. The API is Paper's own, typed from Paper's jar, with Paper's names.
const duel = (a: Player, b: Player) =>
  Effect.scoped(Effect.gen(function* () {
    const world = yield* Paper.world("duel")
    for (const player of [a, b]) player.teleport(world.getSpawnLocation())
    const loser = yield* Paper.event(PlayerDeathEvent).pipe(
      Stream.map((event) => event.getPlayer()),
      Stream.filter((player) => player === a || player === b),
      Stream.runHead,
    )
    // …
  }))
```

Save the file, and the running server swaps the code. Nobody reconnects.

- **The platform's API is the contract.** You call Paper, Minestom, Velocity and the Minecraft client directly, through types generated from their jars. There is no wrapper to learn and none to wait for.
- **Everything is [Effect](https://effect.website).** Games, services, the CLI and hosts are Effect programs: typed errors, resources in scopes, a clock you can script in tests, and traces for free.
- **Live, and never forced into a shape.** Bundles come and go in a running server like plugins. Matches start and end inside it. An SMP with twenty extensions and a 1v1 server with a hundred arenas are the same thing. Java plugins and servers you already have are welcome too.
- **Tests without a server.** A game's rules are plain Effect code that runs in Bun with a scripted clock, and its stories replay what players did.

## How a player gets in

```mermaid
flowchart LR
  client(["Minecraft client<br/>types arena.example.net"])
  dns[("DNS<br/>CNAME &lt;key&gt;.&lt;edge domain&gt;")]
  edge["Edge<br/>reads the name,<br/>forwards bytes unread"]
  router["Your router (optional)<br/>route(handshake) → server"]
  server["Your server<br/>Paper + Minekube runtime"]

  client -. resolves .-> dns
  client -- TCP --> edge
  edge -. asks once, caches .-> router
  edge -- "iroh · PROXY v2" --> server
```

1. **Your domain holds your key.** One DNS record points at an edge, and your domain's key is the first label of the target. Whoever owns the domain owns the game, and a forgotten record cannot be taken over.
2. **The edge only forwards.** It reads the hostname from Minecraft's first packet and passes the still-encrypted bytes over [iroh](https://iroh.computer) to your server. Because no edge sees what players type, any edge can serve any domain: Minekube's, someone else's, or your own. DNS decides.
3. **Your server proves it may serve.** Its key carries a chain anyone can check: your domain delegated to a host, and the host vouched for the server it started. Nobody approves servers one by one, and a stolen server key is worth minutes.
4. **Routing is yours.** A router answers where a connection goes and never carries a byte. Any server can pass a player on with Minecraft's own transfer, and a proxy can hold players across switches. Pick what fits.

## Start small, outgrow us

Every step uses the same keys, the same code and the same contracts. Moving up never means starting over.

| | You run | Minekube's part |
|---|---|---|
| **Try it** | `mk dev` on your laptop, with hot reload | a name like `arena.g.minekube.net` and its edges |
| **Your domain** | the same server, under `arena.example.net` | its edges, until you run your own |
| **Always on** | the host agent on your machine or Kubernetes cluster, or the Minekube plugin on a server you already rent | nothing |
| **Your own edges** | edges on your addresses; your DNS points at them | nothing |
| **Your own platform** | the whole stack, forked or as it is | nothing, and others still reach you by domain |

Hosting is a role, not our program. Anyone can write a host on a provider's API and vouch for the servers it starts. How strongly instances are isolated (not at all, a container, gVisor, a microVM) is the host operator's choice, never ours.

## The layers

| Layer | What lives there | Knows Minecraft? |
|---|---|---|
| **0 · Primitives** | Key, connection, domain, capability, edge, bundle (code is its BLAKE3 hash) | only the edge's handshake reader |
| **1 · Data path and runtimes** | `mk node` in Rust (edge, iroh, blobs, gossip, an HTTPS proxy for its programs), the runtimes in Paper, Minestom, Velocity and Fabric, the host agent, rollout | runtimes and readers |
| **2 · SDKs** | `minekube` (the core), one package per platform with its native API, generated types, capabilities, releases, Alchemy resources | one package per platform |
| **3 · Services** | Hosting, iam, subdomains, storage, parties, the `mk` CLI, the dashboard. A service is an HTTPS URL with an RPC contract and runs on a node or on Cloudflare Workers. | no |
| **4 · Deployments** | Minekube's own stack (entry, hub, website), on the same SDKs as yours | as any game does |

Minecraft is where we start, not a limit. Another game is another reader, runtime and platform package on the same layers. Everything also shows up in OpenTelemetry, in your own collector: one trace per player session, every round linked to its players, and bytes counted per domain.

## An architecture you can run

The design is a typed graph in [`architecture/`](architecture/src/Minekube.ts), not a document that drifts away from the code. It holds principles, decisions with every option and trade-off, blocks, features, milestones, findings with their evidence, and possibilities, and its laws are checked on every test run.

```sh
bun run architecture                    # the graph, its laws, and what is buildable now
bun run architecture -- --next launch   # what the first release still needs, in order
```

- **Work is read from the tree, never ticked off.** A block is built when its folder holds code. A feature is accepted when its test in `acceptance/` passes, and done when a docs page covers it.
- **Only what a milestone needs.** `--next launch` lists the decisions its scope still waits on first, then the blocks, so nothing that ships has to change after.
- **Outside in.** Every feature starts as a failing test at the player's boundary. Facts about other people's code are learning tests, so a change upstream shows up as a failing build.
- **Updates without hands.** A new version of Minecraft or a platform is noticed, generated, built and tested by machines. A person only reads a type error or a failing acceptance.

## Repository

| Path | What it is |
|---|---|
| [`architecture/`](architecture) | The graph, its laws, and the work derived from it |
| `acceptance/` | One test per feature, at the user's boundary |
| [`crates/`](crates) | Rust: `node`, the JVM connector, and `minekube` (wire, resolution and capabilities, also as WASM) |
| [`runtimes/`](runtimes) | The runtime core, its Paper, Minestom, Velocity and Fabric forms, and the type generator |
| [`packages/`](packages) | The SDKs: `minekube`, `platform/*`, `types/*`, `host`, `alchemy`, `cli`, `dashboard`, `renderer`, lint rules |
| [`services/`](services) | Hosting, iam, subdomains, storage, parties |
| [`stacks/minekube/`](stacks/minekube) | Minekube's own deployment: entry, hub, website |
| [`examples/`](examples) | Games and services to copy |

People and agents start at [`AGENTS.md`](AGENTS.md). Every folder carries a brief generated from the graph.

## License

[MIT](LICENSE). Domains, edges, APIs and accounts are configuration with Minekube's values as defaults. Run any part of it, or all of it, yourself.
