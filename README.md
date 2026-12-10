<div align="center">

<img src=".github/assets/logo.svg" width="88" alt="Minekube">

# Minekube

**The open way to build game platforms.**<br>
Build Minecraft servers, games and whole platforms that players join by your domain. Change them live, run them anywhere, and keep the plugins you already use.

[What we stand for](#what-we-stand-for) · [The web, for games](#the-web-for-games) · [What you can build](#what-you-can-build) · [How a player gets in](#how-a-player-gets-in) · [Security](#secure-by-design) · [Start small, outgrow us](#start-small-outgrow-us) · [Coding agents](#made-for-coding-agents) · [How you write it](#how-you-write-it) · [Architecture](#an-architecture-you-can-run)

[![License: MIT](https://img.shields.io/badge/license-MIT-35efd0.svg)](LICENSE)

</div>

> [!NOTE]
> Minekube is being rebuilt from [its architecture](#an-architecture-you-can-run), block by block, learning from the previous tree that ran games end to end.

## What we stand for

Minekube is a **commons, not a gatekeeper**. It gives everyone the hard parts that nobody should have to build alone: reaching a server by name, identity, permissions, hosting, live code, and seeing what happens. Then it steps aside. It picks no genre, no host, no isolation and no routing for you; those are your code and your choice.

- **Build your own platform with it,** with your own rules, your own hosts, and your own edges, or fork all of it. It is MIT.
- **Or start on what Minekube runs,** with names, edges and a hub for those who are small or just getting started, and **outgrow it** without asking, paying or migrating. Your keys, your domain and your code were yours from the first day.
- **Minekube's own deployment is one among equals.** Our hub and our features are built on the same public SDKs as yours. A gap we hit gets closed for everyone, and nothing we run has power over what you run.

## The web, for games

**Everything web development gave developers, for games.** Minekube is an open toolkit for games, mods, clients and whole platforms, starting with Minecraft, built from first principles: primitives, not opinions.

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

## What you can build

- **Server-side games** on Paper or Minestom: minigames, an SMP that grows a plugin at a time, a server with a hundred arenas.
- **Servers as code:** a server's version, Java plugins, settings and lifecycle, declared, reviewed and rolled out like any other code.
- **Client mods that come with the server,** the way a page brings its scripts, and the player's own tools that come with the player.
- **Routing and networks:** a router that only answers where a connection goes, a lobby that passes players on by transfer, or a Velocity proxy that holds them.
- **Services** that other games call or subscribe to: friends, parties, matchmaking, storage, on a node or on Cloudflare Workers.
- **Players that are programs:** test players in CI, bots and AI players, cameras that film a world for the browser.
- **Hosts and whole platforms:** a host on your machine, your cluster or a provider's API, your own edges, or the entire stack.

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
2. **The edge only forwards.** It reads the hostname from Minecraft's first packet and passes every byte on unread over [iroh](https://iroh.computer) to your server. Because no edge sees what players type, any edge can serve any domain: Minekube's, someone else's, or your own. DNS decides.
3. **Your server proves it may serve.** Its key carries a chain anyone can check: your domain delegated to a host, and the host vouched for the server it started. Nobody approves servers one by one, and a stolen server key is worth minutes.
4. **Routing is yours.** A router answers where a connection goes and never carries a byte. Any server can pass a player on with Minecraft's own transfer, and a proxy can hold players across switches. Pick what fits.

## Secure by design

Security is not a layer on top. It follows from how the parts are built.

- **Keys, not passwords.** Every server, host, edge, service and developer has its own Ed25519 key, made where it is used and never sent anywhere. There are no shared secrets (a proxy proves itself with a capability, not Velocity's forwarding secret) and no static tokens.
- **Capabilities, not accounts.** Permission is a signed token: your domain's key grants exactly what it means to, anyone can narrow it further offline, and anyone can check it without asking a server. Working tokens live for minutes and are bound to the key that holds them; longer delegations can be taken back at any time.
- **Encrypted on every hop.** In online mode, Minecraft's own encryption runs from the player's client to your server, and edges only pass it through. Between edge and server every byte travels in iroh's QUIC, encrypted and authenticated by keys. Calls between services are TLS to the service itself, with every request signed (RFC 9421).
- **Boundaries that hold whatever the code does.** Bundles you did not choose yourself run sandboxed, with only the methods their permissions allow and a watchdog over their time. Instances run in the isolation class their host picks, from a container to a microVM.
- **Private by default.** Edges never see what players type. Telemetry goes to your own collector, never to Minekube, and it records a client's network, never its full address.

| If… | then… |
|---|---|
| someone watches an edge | they see a hostname; the game itself goes on unread |
| a DNS record is forgotten | it names your key, so nobody else can serve under it |
| a server's key is stolen | it is worthless within minutes, because its host stops vouching for it |
| a host is compromised | your domain takes its delegation back with a signed block list |
| a bundle you subscribed to wants more | it gets nothing until you agree to the new permissions |
| a release is broken | it runs on one server first and rolls back on errors, blocked until the next |
| someone floods an edge | limits per address and per domain hold it back, set by whoever runs that edge |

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

## Made for coding agents

More and more game code is written with agents. Minekube is built so an agent can go the whole way alone, and so you can trust what it did:

- **It sees the real API.** Types are generated from each platform's jars, so an agent never guesses a method name, and the compiler tells it when it is wrong.
- **Nothing is hidden from it.** With Effect, every error, every dependency and every resource shows in the types, so an agent knows what can fail and what code needs before it runs it. Strict lint rules hold its code to the standard ours is held to.
- **It checks its work in seconds.** Rules run as tests without a server, saving reloads the running server in a moment, and a hosted Minecraft client lets it play what it built.
- **It sees what happens.** Every message and state, live or recorded, and the traces from edge to bundle are open to it over MCP.
- **It knows where it is.** A new project comes with a skill and the MCP setup for agents. In this repository, every folder carries a brief, and the architecture graph names the next step.

## How you write it

The code is TypeScript with [Effect](https://effect.website): the glue between everything, as on the web, and the language agents write best when every error and dependency is in the types. Around your server and the Java plugins on it, the same code sets the server up, adds the game's rules, routes players and runs hosts, with types, tests and a reload in a moment. The same core, `minekube`, runs everywhere; only the platform packages differ.

```mermaid
block-beta
  columns 6
  title["One Effect codebase, wherever it runs"]:6
  paper["GraalJS in<br/>Paper · Minestom"] velocity["GraalJS in<br/>Velocity"] fabric["GraalJS in the<br/>Fabric client"] bun["Bun"] workers["Cloudflare<br/>Workers"] browser["Browser"]
  games["Game bundles<br/>main · bootstrap"] proxies["Proxy bundles<br/>routing that<br/>holds players"] clients["Client bundles<br/>player bundles<br/>bots · cameras"] programs["Setup programs<br/>routers · services<br/>host agent · mk CLI<br/>tests"] edgeapps["Services<br/>routers<br/>tests in workerd"] web["Dashboard<br/>live view<br/>renderer"]
  rust["Underneath, in Rust and not Effect: mk node (edge, iroh, blobs, gossip) and the JVM connector"]:6
  classDef title fill:#35efd0,stroke:#35efd0,color:#0b1b19,font-weight:bold
  classDef runtime fill:#c9faf1,stroke:#35efd0,color:#0b1b19,font-weight:bold
  classDef base fill:#eeeeee,stroke:#bbbbbb,color:#333333
  class title title
  class paper,velocity,fabric,bun,workers,browser runtime
  class rust base
```

The code below shows the shape the SDKs are taking.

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

## The layers

Each layer builds only on those below it. Everything above the primitives is optional, and everything at the top is anyone's.

```mermaid
block-beta
  columns 6
  t4["4 · Deployments: yours, and Minekube's as one among equals"]:6
  yours["Your stack<br/>games · routers · services"]:2
  stack["Minekube's stack<br/>entry · hub · website"]:2
  examples["Examples to copy"]:2
  t3["3 · Services: HTTPS URLs with RPC contracts, on a node or on Workers"]:6
  iam["iam<br/>Mojang · OIDC"] hosting["Hosting"] subdomains["Subdomains"] storage["Storage"] parties["Parties"] tools["mk CLI<br/>Dashboard"]
  t2["2 · SDKs"]:6
  core["minekube core<br/>bundles · capabilities<br/>releases · transfer"]:2
  platforms["One package per platform<br/>Paper · Minestom<br/>Velocity · Client"]:2
  types["Generated types<br/>from the jars"] alchemy["Alchemy<br/>resources"]
  t1["1 · Data path and runtimes"]:6
  node["mk node (Rust)<br/>edge · iroh<br/>blobs · gossip"]:2
  runtimes["Runtimes (GraalJS)<br/>Paper · Minestom<br/>Velocity · Fabric"]:2
  host["Host agent<br/>isolation classes"] rollout["Rollout<br/>canary · rollback"]
  t0["0 · Primitives"]:6
  key["Key"] connection["Connection"] domain["Domain"] capability["Capability"] edge["Edge"] bundle["Bundle"]
  classDef title fill:#35efd0,stroke:#35efd0,color:#0b1b19,font-weight:bold
  class t4,t3,t2,t1,t0 title
```

Only the edge's handshake reader, the runtimes and the platform packages know Minecraft, and Minecraft is where we start, not a limit. Another game is another reader, runtime and platform package on the same layers. Everything also shows up in OpenTelemetry, in your own collector: one trace per player session, every round linked to its players, and bytes counted per domain.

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
