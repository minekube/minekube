<div align="center">

<img src=".github/assets/logo.png" width="88" alt="Minekube">

# Minekube

**The open way to build game platforms.**<br>
Build Minecraft servers, games and whole platforms that players join by your domain. Change them live, run them anywhere, and keep the plugins you already use.

[Why](#what-we-stand-for) · [The web, for games](#the-web-for-games) · [Build](#what-you-can-build) · [Start small](#start-small-outgrow-us) · [How it works](#how-a-player-gets-in) · [Security](#secure-by-design) · [Agents](#made-for-coding-agents) · [Code](#how-you-write-it) · [Architecture](#an-architecture-you-can-run)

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
| APIs you subscribe to | Services at HTTPS URLs, and features that arrive on your servers as bundles |
| Deploys and rollbacks | Releases by content hash, a canary on one server, a rollback in one step |
| Headless browsers | Hosted Minecraft clients, many at once, for tests, bots and cameras |
| DevTools in a tab | Every message and state, live or recorded, traces from edge to bundle, and a world watched in the browser |

## What you can build

<table>
<tr>
<td width="33%" valign="top"><b>Games</b><br>Minigames, an SMP that grows a plugin at a time, a server with a hundred arenas, on Paper or Minestom.</td>
<td width="33%" valign="top"><b>Servers as code</b><br>Version, Java plugins, settings and lifecycle, reviewed and rolled out like any other code.</td>
<td width="33%" valign="top"><b>Client mods</b><br>Code that comes with the server, the way a page brings its scripts, and tools that come with the player.</td>
</tr>
<tr>
<td width="33%" valign="top"><b>Routing</b><br>A router that only answers, a lobby that passes players on, or a proxy that holds them.</td>
<td width="33%" valign="top"><b>Services</b><br>Friends, parties, matchmaking, storage, for your games and anyone who subscribes.</td>
<td width="33%" valign="top"><b>Players that are programs</b><br>Test players in CI, bots and AI players, cameras that film a world.</td>
</tr>
</table>

And above all of it: **hosts and whole platforms**, on your machine, your cluster, a provider's API, or the entire stack.

## Start small, outgrow us

```sh
mk init arena    # a game, its stack, its tests, and a skill for your agent
mk dev           # live on your laptop at arena.g.minekube.net, reloaded on save
mk deploy        # always on: your machine, your cluster, or a server you already have
```

Every step uses the same keys, the same code and the same contracts. Moving up never means starting over.

| | You run | Minekube's part |
|---|---|---|
| **Try it** | `mk dev` on your laptop, with hot reload | a name like `arena.g.minekube.net` and its edges |
| **Your domain** | the same server, under `arena.example.net` | its edges, until you run your own |
| **Always on** | the host agent on your machine or Kubernetes cluster, or the Minekube plugin on a server you already rent | nothing |
| **Your own edges** | edges on your addresses; your DNS points at them | nothing |
| **Your own platform** | the whole stack, forked or as it is | nothing, and others still reach you by domain |

Hosting is a role, not our program. Anyone can write a host on a provider's API and vouch for the servers it starts. How strongly instances are isolated (not at all, a container, gVisor, a microVM) is the host operator's choice, never ours.

## How a player gets in

```mermaid
flowchart LR
  classDef ours fill:#35efd0,stroke:#35efd0,color:#0b1b19
  classDef yours fill:#c9faf1,stroke:#35efd0,color:#0b1b19
  client(["Minecraft client<br/>types arena.example.net"])
  dns[("DNS<br/>CNAME &lt;key&gt;.&lt;edge domain&gt;")]
  edge["Edge<br/>reads the name,<br/>forwards bytes unread"]
  router["Your router (optional)<br/>route(handshake) → server"]
  server["Your server<br/>Paper + Minekube runtime"]

  client -. resolves .-> dns
  client -- TCP --> edge
  edge -. asks once, caches .-> router
  edge -- "iroh · PROXY v2" --> server
  class edge ours
  class router,server yours
```

1. **Your domain holds your key.** One DNS record points at an edge, and your domain's key is the first label of the target. Whoever owns the domain owns the game, and a forgotten record cannot be taken over.
2. **The edge only forwards.** It reads the hostname from Minecraft's first packet and passes every byte on unread over [iroh](https://iroh.computer) to your server. Because no edge sees what players type, any edge can serve any domain: Minekube's, someone else's, or your own. DNS decides.
3. **Your server proves it may serve.** Its key carries a chain anyone can check: your domain delegated to a host, and the host vouched for the server it started. Nobody approves servers one by one, and a stolen server key is worth minutes.
4. **Routing is yours.** A router answers where a connection goes and never carries a byte. Any server can pass a player on with Minecraft's own transfer, and a proxy can hold players across switches. Pick what fits.

## Secure by design

Security is not a layer on top. It follows from how the parts are built.

- **Keys, not passwords.** Every server, host, edge and developer has its own Ed25519 key, made where it is used. No shared secrets, no static tokens.
- **Capabilities, not accounts.** Your domain's key signs exactly what it grants. Anyone can narrow a grant offline and check it without asking a server. Working tokens live minutes; longer delegations can be taken back.
- **Encrypted on every hop.** Minecraft's own encryption runs from client to server in online mode, edge to server is iroh's QUIC, and services speak TLS with every request signed (RFC 9421).
- **Boundaries that hold.** Bundles you did not choose run sandboxed, with only the methods their permissions allow. Instances run in the isolation class their host picks.
- **Private by default.** Edges never see what players type. Telemetry goes to your own collector and never stores a full address.

| If… | then… |
|---|---|
| someone watches an edge | they see a hostname; the game itself goes on unread |
| a DNS record is forgotten | it names your key, so nobody else can serve under it |
| a server's key is stolen | it is worthless within minutes, because its host stops vouching for it |
| a host is compromised | your domain takes its delegation back with a signed block list |
| a bundle you subscribed to wants more | it gets nothing until you agree to the new permissions |
| a release is broken | it runs on one server first and rolls back on errors, blocked until the next |
| someone floods an edge | limits per address and per domain hold it back, set by whoever runs that edge |

## Made for coding agents

More and more game code is written with agents. Minekube is built so an agent can go the whole way alone, and so you can trust what it did:

- **It sees the real API.** Types are generated from each platform's jars, so an agent never guesses a method name, and the compiler tells it when it is wrong.
- **Nothing is hidden from it.** With Effect, every error, every dependency and every resource shows in the types, so an agent knows what can fail and what code needs before it runs it. Strict lint rules hold its code to the standard ours is held to.
- **It checks its work in seconds.** Rules run as tests without a server, saving reloads the running server in a moment, and a hosted Minecraft client lets it play what it built.
- **It sees what happens.** Every message and state, live or recorded, and the traces from edge to bundle are open to it over MCP.
- **It can run what it built.** An agent anywhere, even on Cloudflare Workers, is a caller like `mk`: its own key, only the rights you gave it, no node to run. It starts servers and networks, reads logs, changes files inside an instance and releases bundles, over MCP or as code, and every call is signed and traced.
- **It knows where it is.** A new project comes with a skill and the MCP setup for agents. In this repository, every folder carries a brief, and the architecture graph names the next step.

## How you write it

The code is TypeScript with [Effect](https://effect.website): the glue between everything, as on the web, and the language agents write best when every error and dependency is in the types. Around your server and the Java plugins on it, the same code sets the server up, adds the game's rules, routes players and runs hosts, with types, tests and a reload in a moment. The same core, `minekube`, runs everywhere; only the platform packages differ.

<p align="center"><img src=".github/assets/runtimes.svg" width="860" alt="One Effect codebase, wherever it runs: game bundles in GraalJS on Paper and Minestom, proxy bundles on Velocity, client, player and bot bundles in the Fabric client; setup programs, routers, services, the host agent, the mk CLI and tests in Bun; services, routers and tests on Cloudflare Workers; the dashboard, live view and renderer in the browser. Underneath, in Rust and not Effect: mk node and the JVM connector."></p>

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

- **The platform's API is the contract.** Paper, Minestom, Velocity and the client, called directly with their own names. No wrapper to learn, none to wait for.
- **Never forced into a shape.** Bundles come and go in a running server like plugins, and matches start and end inside it. An SMP with twenty extensions and a 1v1 server with a hundred arenas are the same thing.
- **Tests without a server.** Rules are plain Effect code that runs in Bun with a scripted clock, and stories replay what players did.

## The layers

Each layer builds only on those below it. Everything above the primitives is optional, and everything at the top is anyone's.

<p align="center"><img src=".github/assets/layers.svg" width="860" alt="Five layers. 4 Deployments: your stack, Minekube's stack with its dashboard, examples. 3 Services: iam (outside logins and members), subdomains, storage, parties, the mk CLI and MCP tools. 2 SDKs: the minekube core, one package per platform, generated types, Alchemy resources. 1 Data path and runtimes: mk node in Rust, the GraalJS runtimes, the host agent, rollout. 0 Primitives: key, connection, domain, capability, edge, bundle."></p>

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
| [`packages/`](packages) | The SDKs: `minekube`, `platform/*`, `types/*`, `host`, `alchemy`, `cli`, `mcp`, `renderer`, lint rules |
| [`services/`](services) | iam, subdomains, storage, parties |
| [`stacks/minekube/`](stacks/minekube) | Minekube's own deployment: entry, hub, dashboard, website |
| [`examples/`](examples) | Games and services to copy |

People and agents start at [`AGENTS.md`](AGENTS.md). Every folder carries a brief generated from the graph.

## License

[MIT](LICENSE). Domains, edges, APIs and accounts are configuration with Minekube's values as defaults. Run any part of it, or all of it, yourself.
