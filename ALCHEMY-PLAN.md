# Alchemy as how Minekube is declared

The spike, its results and the plan for the build. Spike code: `packages/sdk/alchemy` (`@minekube/alchemy`), `examples/friends/alchemy.run.ts`, `packages/sdk/alchemy/test/`. Nothing here is released, deployed or published.

## Decisions of 8 December (they replace what below says otherwise)

Taken with the founder while the rebuild ran. The rest of this file is rewritten to match at the end of the build; until then, this section wins.

**Servers, instances, hosts**

1. **One model for the stack and for code: the API's requests.** A server in the stack is `Minekube.Instance(id, { network, ...ensureRequest })`, whose props are exactly the API's `ensure` request (`@minekube/network`), the same type `instances.ensure(...)` takes at runtime and `mk instances` sends. The stack is only the declarative owner of it (plan, diff, `set`, delete when gone); code owns what it starts itself. `Minekube.Server` goes; "server" and "instance" meant the same.
2. **The platform and its version come from the platform's package.** `Paper.spec({ memoryMiB, volumes?, properties?, class?, version? })` and `Minestom.spec(...)` give a typed `Spec<"paper">`: the platform from the package, Paper/Minestom and the Minekube runtime from the Minekube release that package is (package.json and the lockfile are the one declaration; `mk upgrade` moves it). `version` only pins another platform version the release supports. No `platform: "paper"` string, no `Runtime` resource with `latest`.
3. **No kinds, templates, fleets or `allocate` of ours** (as `docs/cloud-games.md` "Three levels" already said). Level 0 is the API's primitives (`ensure`, `get`, `list`, `set`, `delete`, `watch`, `ready`); a "kind" is the project's own function that builds a request, with memory or anything else computed from its input. Our blocks: `Paper.spec`, `Instances`, `Instance.encode(schema, value)` and `Instance.input(schema)`. `Instance.define`, `WrongDefinition` and the spec's `definition` go.
4. **The spec is the API's standard spec; a host announces what it runs.** `Spec` and `Capabilities` (versions, classes) in `packages/platform/network/src/Instances.ts` are the contract. `Host.make`, `@minekube/minekube-host`, a host-defined `run` schema, the `minecraft/v1` envelope (API primitive B(4) above) and `always` go. The plan checks a server against the host's capabilities and the network's grant before anything deploys. JVM system properties are a generic `properties` record in the spec, any platform; `minestom.accept-transfers` stays the host's own default.
5. **Deployments to runtime instances go by selector** (`on: "game=bedwars"`), and a deployment adds its bundles' platform (`minekube.com/platform`) to it, so Paper bundles never land on Minestom whatever code starts.

**Routes**

6. **`entry` leaves the server.** The entry is a route (decided 6 December, `docs/projects.md`): `Minekube.Route(id, { network, hostname: "", to: instance | selector })`, one resource per hostname so several stacks can each claim their own; the API refuses conflicts. Without a route the entry stays `minekube.com/entry=true`. API (`PUT /v1/networks/:network/routes/:hostname`), `mk route`, stack.

**Permissions and access**

7. **A fixed model of ours, written declaratively by developers.** `@minekube/permissions` (relationship-based, Effect, Durable Objects) holds the model; developers only say who has which role on their network: `Minekube.Access(id, { network, role, subjects })`, `Minekube.Oidc(id, { issuer, subject })` for CI without static tokens, `Minekube.player(name)`, `Minekube.serversOf(network)`. A resource writes and removes exactly the tuples it declares. No types or relations of their own, a tuple limit per network: game logic (ranks, build rights) stays in the game. API `GET/PATCH /v1/networks/:network/access`, `mk access`, stack. `TrustServers`' trust rule and `LoginRole` become access roles (`join`, `api#login_server`).
8. **Stored tuples are decisions; what a token proves comes per request** as contextual tuples (a member's instance, an OIDC rule match). Memberships, sessions and enrollments stay as they are.
9. **Hosts are owned by accounts** (`host#owner@account`): anyone grants their own host to their own network, no admin. A host proves itself with its own Ed25519 key, enrolled once with a short-lived single-use code that `Minekube.Host` gives; this replaces the operator role `host` with a projected ServiceAccount token. Open: whether `MINEKUBE_OPERATORS` only bootstraps the first admin, and whether a `viewer` role is needed (default until answered: first admin only, no viewer).

**Akua (Minekube Cloud)**

10. **The way to your own server or cluster is the user's own Akua account, and the user pays Akua directly.** Minekube builds no billing of its own: no Minekube workspace per account, no proxy of Akua's API, no Akua credentials at Minekube. Trying without any account is Minekube's own Cloud Games host with its free share (a grant). An own Akua account is optional but recommended for anyone who wants control; moving a workspace into a user's own account is a later question.
11. **Akua's own ways, declared in the stack:** an Akua Alchemy provider (`Akua.Cluster`, `Akua.NodePool` (Akua orders the Hetzner machines), `Akua.JoinToken` (your own Linux server), `Akua.Install`, `Akua.Upstream` (private images pulled through Akua), `Akua.Package` (KCL from a directory, published with `akua pkg publish` when it changes)). Never a raw VM plus a hand-installed Kubernetes. Built first in `infra/`, extracted later as `@akua/alchemy`. The Cloud Games host ships as an Akua Package next to `@minekube/host-kubernetes`; our own prod moves the same way later.
12. **Without static tokens where Akua allows it.** The Akua provider uses the user's own Akua CLI session on their machine. In CI it needs an Akua API token until Akua offers OIDC federation; whether CI waits for that is open. A host needs no cluster issuer: it proves itself with its own key (9).

**Docs**

13. **A page on how a project grows**, from `mk init` to a monorepo: one game; with a Worker; lobby and rounds; several games on one network (one stack at the root, or one per game with a network stack the others read through a typed handle, Alchemy's rule: what deploys on its own cadence gets its own stack); team and stages with CI over OIDC; an own host through Akua; several networks. Each step an example in the repo that tests run. Written once instances, routes and access are built.

**Order of the build from here:** commit the CLI and bindings work; spec and `Minekube.Instance`; routes; access (with account-owned hosts and host keys); Akua provider and host Package; docs.

## Decisions on one page

**Taken (the founder's):** newest Alchemy (now `2.0.0-beta.88`); `mk` stays the thin, friendly entry and runs the project's stack; `alchemy dev` is the engine behind `mk dev`; Alchemy is the config surface, the Minekube HTTP API stays the truth and the enforcement; Alchemy drives Vite. **Corrected since:** a game's bundles are declared in the stack with their entries, as a Worker's `main` is; a game is composed of layers (platform, server with its runtime and plugins, bundles, version, deployment), each its own resource, typed so that a bundle written against the Paper API only goes onto Paper; `vite.config.ts` is only for Vite plugins of the project's own, and optional (friends has none now). See "A game, composed".

**What the spike settles:**

1. **One provider package, `@minekube/alchemy`, calls only the API**, at any URL (`MINEKUBE_API`, else `mk api` on this machine). Resources: `Network`, `Rule`, `Game`, `Instance`, `Host.Grant`, and `Host.make` for typed hosts. No logic lives only in the provider: each resource is one or two API calls, and `read` asks the API.
2. **`Game` is a dual resource.** Live (`alchemy deploy`): one Vite build, one version (`POST /v1/revisions`), `update` when the project's files or `env` change. Local (`alchemy dev`): Vite watches, and every save goes to the network as a version through the same API. So hot reload is the same loop for a local stage and a remote one: "dev is a mode, not a place" holds.
3. **Hosts are modules, typed by their own Schema.** `Host.make({ name, run: Schema, spec })` and `Host.instance(host)` make a typed instance constructor. Another platform or version is a compile error; more memory than the host gives fails the plan with the host's reason, before any call. The API checks again; the host checks again.
4. **The stack passes values in code, not through `.env` files.** Friends: the network's issuer goes to the Worker, the Worker's URL to the bundle (`define`), from one place.
5. **`mk` wraps, never forks.** `mk dev` = `alchemy dev` on the project's stack plus mk's TUI, dev server and client. `mk deploy` = `alchemy deploy`. `minekube({ targets })` and `mk deploy`'s own upload code go away (see below).

**Needs the founder:**

- **A. Bootstrap the state store for beta.88 (a write to Cloudflare).** beta.88 refuses the staging/prod state store: "expected v9, observed v8". `alchemy state bootstrap --backend cloudflare` (or one deploy with `--yes`) upgrades it, and beta.87 cannot read it after. I did not run it. Until then infra stays plannable only against an empty local state (done: the whole stack evaluates, and only the two DNS records Cloudflare owns already refuse). Your call: run it at the next infra deploy, pinned on beta.88.
- **B. API changes, in this order** (each is API-shaping and waits for your go): (1) host self-grant answer, i.e. hosts as account-owned identities, so a `Grant` is the host's own answer, not an admin call; (2) `DELETE /v1/networks/:network` and an explicit network read (today: no delete, an admin's networks are implicit, so `Network.delete` is a note); (3) network rules `{ principal, can, selector, reference }` replacing `TrustRule`'s one verb `join`; (4) the spec as an envelope plus a host-validated `run` body (`minecraft/v1`), so `Host.make`'s schema is the host's published schema, not a copy; (5) account JWTs, so a stack's token is short-lived and scoped, not the CLI's session. Details under "API primitives".
- **C. Public docs move with the build, not the spike.** `examples/friends` is now a stack; the public `minekube-games` skill (`references/paper-api.md`) and the website (`games/configuration/vite-plugin.mdx`) still show `cloudflare()` in `vite.config.ts`. They change in the build's first step, once you agree with the shape.
- **D. Friends' Worker URL is configuration** (`FRIENDS_BACKEND`), because a Worker's URL is known only after it exists and the Worker must not take its audience from the request (`worker/Caller.ts`). In production a `Cloudflare.Domain` in the stack makes it code. Fine as is?

## What the spike showed

All against the local API in dev slot 41 (`mk api` on `http://localhost:8876`), with local state.

**Plan, apply, update, replace, refuse, destroy** (`packages/sdk/alchemy/test/spike.run.ts`: a network, a trust rule, the friends game, a grant and an instance on the tiny host):

```
Plan: 2 to create, 1 to replace            (first deploy)
[Friends] Built friends (paper 26.3, 771 KB)
Done: 3 succeeded (32ms)
{ network: 'alchemy-spike', issuer: 'http://localhost:8876/n/alchemy-spike', version: '2b572f73…', lobby: 1 }

Plan: no changes                            (plan again: every resource noop)

SPIKE_MEMORY=2048 SPIKE_SUBJECT=lobby-      (memory changed, rule's subject changed)
Plan: 1 to update, 1 to replace
[Lobby] update      -> instance generation 2, 2048 MiB (mk instances get lobby)
[Servers] replace   -> mk trust list: only "sub starts with lobby-"

SPIKE_MEMORY=4096
ERROR: HostRefused: tiny does not run this: Expected a value between 512 and 2048   (plan, no call made)

destroy
Plan: 5 to delete … Done: 5 succeeded
[Network] alchemy-spike stays: the Minekube API has no way to delete a network yet
```

**Typed hosts and layers** (`packages/sdk/alchemy/test/Host.test.ts`, `TinyHost.ts`): `{ platform: "minestom" }` and `{ version: "1.21.4" }` on the tiny host, `Host.minestom(TinyHost)`, a Paper entry in a Minestom game and a Paper game `on` a Minestom server do not compile (`@ts-expect-error`, which itself fails if they ever do); 4096 MiB fails the decode.

**The composed game** (the same spike stack, Paper from the tiny host, a `Server` with the friends game `on` it):

```
Plan: 7 to create, 1 adopted     Network adopted; tiny-paper, TinyGrant, Lobby, Spare, Servers,
                                 Friends/friends, Friends/Version, Friends/Deployment created
Plan: no changes                 (again)
-- edit examples/friends/src/Lobby.ts --
Plan: 3 to update                Friends/friends, Friends/Version, Friends/Deployment; Lobby (the server) noop
```

**`alchemy dev` on friends** (`examples/friends`, `bun run dev`; on Bun, which Cloudflare's Vite plugin could not do):

```
Plan: 2 to create, 1 to adopted, 3 binding changes
[Lobby] create (local)  [Network] adopted  [Worker] create (local)
friends built: friends runs version b81e837b521d on *
[Worker] ready at http://localhost:12887
-- save worker/index.ts --
[Worker] Rebuilding … Updated in 177ms        (curl shows the new text)
-- save src/Lobby.ts, twice --
friends built: friends runs version 1583d6231620 on *
friends built: friends runs version d01c139694bb on *
```

A save that changes nothing in the output (a comment) publishes the same version, which the API keeps as one. I did not start a Paper server in the slot (a Gradle runtime build and a Paper download): the evidence for the game is each save becoming the network's version; the dev server's swap from a version is the path `mk dev` already uses for fixed instances.

**Upgrade:** `alchemy`, `@alchemy.run/cloudflare`, `@alchemy.run/kubernetes` at `2.0.0-beta.88`; infra type-checks, its tests pass; `mk api` needed one fix (the R2 binding's proxied shape, `apps/cli/api-bundle.ts`) and runs.

## A game, composed

A game is not a Paper server: it is the top of a stack of layers, each its own resource, with no opinion more than its own API needs. As a Worker on Cloudflare, but with the infrastructure under it visible and composable.

```
Host               who runs servers, and what it allows        KubernetesHost, ProcessHost, Pterodactyl, TinyHost
 └ Platform        the server software, pinned                 Minekube.Paper({ version: "26.3" }) -> build 273
    └ Server       an instance of it, with the runtime         Minekube.Server({ platform: paper, ... })
       ├ Runtime   Minekube on that platform                   a plugin on Paper and Velocity, built in on Minestom
       ├ Plugins   anything else on the server                 Minecraft.Plugin (Modrinth, Hangar, a URL), later
       └ Games     bundles, many per server                    Minekube.Game({ platform: paper, on: [lobby] })
          ├ Bundle       one entry, built by Vite              Minekube.Bundle  (Friends/friends)
          ├ Version      the bundles, uploaded, immutable      Minekube.Version (Friends/Version)
          └ Deployment   which servers run the version         Minekube.Deployment (Friends/Deployment)
```

- **A bundle declares itself, as an Effect-native Worker does (built).** The module declares its bundle as a class, with `main: import.meta.url` and the program that runs on the server; the stack only yields the class:

  ```ts
  // src/game.ts
  const program = Effect.gen(function* () {
    const backend = yield* Config.String("FRIENDS_BACKEND"); // what the stack gives, as a Worker's env
    ...
  });
  export default class Friends extends Minekube.Paper.Bundle("friends", { main: import.meta.url }, program) {}

  // alchemy.run.ts
  import Lobby from "./src/game.ts";
  yield* Minekube.Game("Lobby", { root, platform: paper, bundles: [yield* Lobby], runtime, network: network.name, on: "*", env: { FRIENDS_BACKEND: backend } });
  ```

  How it works (`packages/sdk/alchemy/src/BundleClass.ts`, `Build.ts`, `OnServer.ts`): yielding the class gives `{ name, platform, main, sdk }`, `sdk` being the version of `@minekube/paper` the project installed (found as Node resolves it, so it works in any repo). The Bundle provider writes the entry the runtime loads, `.minekube/alchemy/<name>.entry.ts`: `export default Paper.make(Bundle.program.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))))`, and builds it with Vite, where a plugin resolves `@minekube/alchemy` to `OnServer.ts` (types only, a class holding the program), so nothing of Alchemy or the stack is in the bundle: verified, the only trace in `friends.js` is that small shim. That is simpler than Alchemy's `Platform` with `__ALCHEMY_RUNTIME__` and does the same for us; `Paper.Bundle<Self>()(...)` with the self type, as Alchemy writes it, comes when a bundle needs typed bindings beyond `Config`.

  Open: the module now runs in the stack too (Bun), so it must not touch the JVM at its top level; friends looks its `Java.type`s up when the program starts, which the `minekube/java-type` lint flags (disabled on those lines with the reason). Either the lint learns that a bundle module's program is the place, or `Java.type` gets a lazy form in the SDK. `Minestom.Bundle` and `Velocity.Bundle` are the same factory with another platform and SDK, not built yet.
- **A bundle is not tied to where it runs (founder).** Bundles are shared with the community, deployed to staging and then production, or onto chosen servers: so a bundle names no network, no servers and no concrete resource. It is code plus what it needs, as Effect requirements (`yield* Backend`), and its type carries them (`Paper.Bundle<"friends", Backend>`). Whoever assembles it provides them, as a Layer, in a module of their own (`Friends.program.pipe(Effect.provide(BackendRpc(FriendsWorker)))`), where the bindings to concrete resources live; a project that is its own deployer may do it in the same module. Where it runs is the stack's: a `Deployment` with `network` and `on`, per stage; promoting is the same Version (same digest) in another Deployment. A bundle whose requirements nobody provides does not compile.
- **Next: bindings, the bundle reaches what the stack declares (plan).** As `apps/platform/api/src/Api.ts` does: the class takes two Effects, the deploy-time props (`main`, network, platform, `on`; only the stack runs it) and the program. Each `yield*` of a resource in the program is a binding: at plan it tells the provider what the bundle needs, on the server it gives a typed client, as `yield* Cloudflare.R2.ReadWriteBucket(BundleBucket)` does in the Worker. For friends: `const backend = yield* Minekube.Rpc(FriendsWorker)` gives the RPC client, with the Worker's URL as the audience of the server's tokens, and the Worker gets the network's issuer as its binding. FRIENDS_BACKEND and the localhost default (decision D) go away; `yield* Minekube.Network.bind(network)` gives the network's name and issuer the same way. Then the Game itself can live in the module (`export default class Lobby extends Minekube.Paper.Game<Lobby>()("Lobby", props, program)`), with the stack only yielding it. What it costs: the two phases, as Alchemy's `Platform` has them (`__ALCHEMY_RUNTIME__` folded by the build so plan-only code drops out), in place of today's shim, and for each binding a small server half in the SDK (a token, a client), nothing on the JVM.
- **The runtime, declared and versioned (built: resolve and check; plan: install).** `Minekube.Runtime("Runtime", { platform: "paper", version: "latest" | "<build>" })` is the Minekube runtime as a resource: the plugin on Paper and Velocity, the server itself on Minestom. It resolves from the releases `MINEKUBE_RELEASES` names (GitHub's `<releases>/latest` and the release's `manifest.json`, as `mk upgrade` reads them; a fork names its own, no domain is in the code) to `{ build, version, url, sha256 }`. `latest` asks on every plan, so a new release is an update. A `Game` with `runtime` checks each bundle's SDK against it (`compatible`: the same major, the same minor while 0.x, the runtime not older) in the Deployment's plan and again before it publishes: tried against the latest real release (75b2593db24a, version 0.1.0), with `@minekube/paper` set to 0.2.0 the plan fails with "The runtime 0.1.0 does not run bundles built against SDK 0.2.0", nothing deployed.

  What is plan only:
  - **Installing it.** The resource knows which jar and its digest; no server takes it yet. The server's spec names its runtime (`Server({ platform: paper, runtime })` into the spec envelope, primitive 4), and the host installs it as itzg's image installs plugins from a URL with a digest; until then the host's image carries the runtime it was built with, and a local dev server the checkout's `runtimeJar`.
  - **Upgrade instead of refuse.** `version: "compatible"` would pick the newest release whose runtime runs the bundles, so a bundle on a newer SDK moves its servers forward in the same plan (the servers roll, through the host's replace).
  - **A real contract.** Every release today says version 0.1.0, and the SDKs and runtimes share it. The check should read a declared range: the runtime's bundle contract version in the release manifest, and the SDK's in its `package.json`, so an SDK patch does not need a runtime release. Releases with semver versions are a release-process change.
- **For a developer in their own repo.** What they need: `alchemy`, `@minekube/alchemy` and the platform's SDK from npm, the releases URL, and the Minekube API's URL. What blocks it today: `@minekube/alchemy` is private and imports `@minekube/cli` (`upgrade`, `platforms`, `minekube-api`); those helpers (the releases lookup, Paper's Fill, the token) move to `@minekube/network` or a small public package first, then `@minekube/alchemy` is published with the SDKs.
- **Types follow the layers.** A bundle class is for one platform (`Declared<"paper">`); a game for `paper` takes only Paper bundles and goes only `on` Paper servers; `Host.paper(host)` exists only for a host that runs Paper. All three are compile errors in `packages/sdk/alchemy/test/Host.test.ts`. Another backend is another platform resource, its bundle class and its runtime, nothing else.
- **Several games on one server** are several deployments: a server runs the bundles of every deployment that picks it (the API's rule, newest wins per bundle name). `on: [lobby]` is the selector `minekube.com/instance in (lobby)`; `on: "*"` or a label selector works as before.
- **The runtime is a layer, not a given.** Paper and Velocity load Minekube as a plugin, Minestom has it compiled in (`apps/runtimes/minestom`). Today the host's image carries it; with the spec envelope (primitive 4) the server declares its runtime and plugins and the host installs them, as itzg's image does from environment variables. A host that offers "a container, it is yours" then takes any of it.
- **Plan output reads like the layers.** A code change: `Friends/friends update`, `Friends/Version update`, `Friends/Deployment update`, the server `noop`. A new Paper build: `Paper update`, and every bundle for it rebuilds.
- **Dev stays one loop**: in `alchemy dev` the Game declares `Lobby/Dev` instead of the three, which watches and publishes every save (Alchemy's outputs do not flow downstream on their own in dev, so one resource owns the loop, as `StaticSite` does with `Command.Dev`).

## Two layers: the platform from the bottom up, the API as the seam

Everything is Alchemy, from Cloudflare, Kubernetes and DNS up, but in two layers joined by one value, the API's URL:

- **The platform layer** builds a Minekube from lower providers, as components: `Api` (a Worker, its Durable Objects and R2 on `@alchemy.run/cloudflare`), `Relay` (the iroh relay and TCP ingress on `@alchemy.run/kubernetes`, today `infra/src/Relay.ts`), `KubernetesHost` (Cloud Games), `FreeTier`, DNS. Each is a dual resource: `alchemy dev` runs the API in workerd and the relay as a process (what `mk api` and `mk relay` do now by their own code), deploy runs them on the cloud. Our infra, a self-hoster and a fork deploy the same components.
- **The network layer** (`Minekube.Network`, `Rule`, `Game`, `Instance`, `Grant`) calls only the API whose URL it gets, never the relay or the cluster beneath. A game developer has no rights on Minekube's relay or cluster, and the relay serves every network: as a sub-resource of a network it would carry logic the API does not have and privileges no user holds.

One stack can hold both, which is "deploy the whole picture": `const minekube = yield* Minekube.Platform(...)`, then `Minekube.providers({ api: minekube.url })` for the networks on it. A developer on Minekube's platform writes only the second half, with Minekube's URL.

## Everything that is infrastructure is a provider; only the game is code

The founder's line: everything infrastructure, local or remote, is managed by Alchemy; what is left is the game's code, and even that can sit in the stack, as an Effect-native Worker's does in `Cloudflare.Worker("Api", Effect.gen(...))`. The runtimes stay what runs a bundle; the stack describes which runtime, where, with what.

**What the CLI runs today that is infrastructure**, and the resource it becomes (each a dual resource: `local` in `alchemy dev`, `live` on a deploy):

| CLI today | Resource | Local mode | Live mode |
| --- | --- | --- | --- |
| `mk api` (workerd, `api-bundle.ts`, `operator.ts`'s key) | `Minekube.Api` (platform layer) | workerd, the operator key in the stage's state | the Worker on Cloudflare (`infra`'s `Api`) |
| `mk relay`, the relay `mk server --join` starts (`relay.ts`) | `Minekube.Relay` | the relay process, iroh relay included | a Deployment on Kubernetes (`infra/src/Relay.ts`) |
| `mk server` (`server.ts`, `platforms.ts`, `minestom.ts`, `eula.ts`, `properties.ts`, `stop.ts`) | `Minecraft.Paper`, `Minecraft.Minestom` (see below), and `DevServer` as the host that runs them | a process in `.dev/server` | a container on a host |
| `mk server --network` (Velocity, lobby, arena) | `Minecraft.Velocity` and two `Minecraft.Paper`, a stack of its own | processes | containers |
| `mk daemon --host`, the process host (`host.ts`) | `Minekube.ProcessHost`: a host component like `KubernetesHost` | processes on this machine | a host on any machine |
| portless routes (`portless.ts`, `portless-routes.ts`) | `Portless.Route({ name, port })` | a route in portless's store, removed on delete | none (a domain in live) |
| devtools, `mk share` (world streams to a relay Worker) | `Minekube.Devtools`, `Minekube.Share` | the local server, a stream | the share Worker (`infra/src/Stream.ts`) |
| `mk types`, `maven.ts` (jars for types) | stays a build step, fed by the host's `runs` | | |
| `mk client`, `mk daemon`, Prism accounts | stay `mk`: a person's client is no infrastructure | | |

What is left in `mk`: the TUI, login, the client, `mk init`, and calling `alchemy`. The dev slot (`slot.ts`) becomes the stage's port offset, read by the local providers.

**A Minecraft server as layered providers**, rethought from what `itzg/docker-minecraft-server` and its Helm chart configure through environment variables (from their docs as I know them; to check in the build): the server type and version, memory and JVM flags, the EULA, `server.properties` (MOTD, difficulty, online mode, max players, seed), whitelist and ops, RCON, plugins and mods from URLs, Spiget, Modrinth and CurseForge, modpacks, a world to download, config files copied or JSON-patched, auto-pause, health checks, backups as a sidecar. As Effect resources, typed by Schema, each its own:

- `Minecraft.Server` (`Paper`, `Velocity`, `Minestom`, `Fabric` ...): platform, version, memory, JVM, EULA; the Minekube runtime as one plugin among others.
- `Minecraft.Properties`, `Minecraft.ConfigFile` (a typed patch of `paper-global.yml`, `velocity.toml`), `Minecraft.Plugin` (from Modrinth, Hangar, Maven, a URL; with its SHA-256), `Minecraft.World`, `Minecraft.Ops`.
- Under them a `Files` and `Process` seam that each host implements: a directory and a process locally, a volume and a container on Kubernetes, the panel's file and power API on Pterodactyl.
- A game is then the bundles plus any of these: a Paper server with three Modrinth plugins and a world is a stack, not a Dockerfile.

**The host decides what it runs.** Its schema is its policy: one host allows only Minekube games on Paper with limited egress (the free share of Minekube's Cloud Games host), another any `Minecraft.Server` with any plugin, another just "a container, it is yours". The stack that names the host gets those types, so a game that asks for more than the host allows does not compile, and the API and the host check again.

**Akua as a provider (`@akua/alchemy`), early.** Clusters as resources (`Akua.Cluster`, node pools, adding a machine), so a developer of Minekube games gets a QA cluster from the same stack, and `KubernetesHost` runs on it: `const cluster = yield* Akua.Cluster(...)`, then `KubernetesHost({ kubeconfig: cluster.kubeconfig })`, then the networks. A hosting company uses the same provider for its own fleet. Nothing in it is Minekube-specific: Akua's API first, the provider calls only it, as `@minekube/alchemy` does with ours.

**Effect-native games.** The bundle class (above) is the first half: the module declares its bundle and its program, as an Effect-native Worker does. The second, later: small games where the module is the whole stack, `Minekube.Game` with the class inline. The runtime's bundle contract stays as it is.

**Skills.** The public `minekube-games` skill teaches the stack as the happy path, and a converting guide (a `vite.config.ts` with targets, a docker-compose with itzg, a Pterodactyl egg) to `alchemy.run.ts`, so a developer's agent moves a project over. The code is the product; Minekube's services are the defaults it points at.

## Resource and provider map

| Resource | Props (what a stack writes) | API calls | Plan semantics |
| --- | --- | --- | --- |
| `Minekube.Network` | `name` | `GET /v1/networks`, `POST /v1/networks` | another name replaces; delete is a note until the API has one |
| `Minekube.Rule` | `network`, `trust: TrustRule` | `POST`, `GET`, `DELETE /v1/trust` | another network, issuer or subject replaces; the rest updates in place |
| `Minekube.Paper`, `Velocity`, `Minestom` | `version`, `build` | PaperMC's download service (Fill) | a new build is an update; bundles for it rebuild |
| `Minekube.Bundle` | `root`, `name`, `main` (the class's module), `platform`, `version`, `env` | none: Vite, from a generated entry | files, module, platform or `env` changed: update |
| `Minekube.Runtime` | `platform`, `version` (`latest` or a build), `releases` | the releases' `latest` and `manifest.json` | a new release under `latest`: update; another platform: replace |
| `Minekube.Version` | `network`, `bundles` (Bundle outputs), `message` | `POST /v1/revisions` without a selector | new bundles: update (a new immutable revision) |
| `Minekube.Deployment` | `network`, `selector`, `version` | `POST /v1/revisions` with a selector and revision, `DELETE /v1/revisions` | another version: update (roll forward or back); another selector: replace |
| `Minekube.Game` | `root`, `platform`, `bundles` (yielded classes), `runtime`, `network`, `on`, `env` | a composite: Bundles, Version, Deployment; `GameDev` in dev | as its parts; a bundle the runtime cannot run fails the plan |
| `Minekube.Server` | `platform`, `network`, `name`, `memoryMiB`, `labels` | an `Instance` | as `Instance` |
| `Minekube.Instance` | `network`, `name`, `spec`, `labels`, `wake`, `initially`, `force` | `PUT`, `PATCH`, `GET`, `DELETE …/instances/:name` | another name or network replaces; a new spec updates (a new generation) |
| `Minekube.Host.Grant` | `network`, `host`, `limits` | `PUT`, `DELETE …/hosts/:host` | admin-only today; the host's own answer after B(1) |
| `Host.make` / `Host.instance` / `Host.paper` | the host's `runs` (platform: version) and `run` schema | none: types plus a decode, then `Instance` or a platform | another platform or version does not compile; a refusal of the schema fails the plan |

Next, in the build: `Proxy` (a Velocity bundle is a `Game` with another selector: no new resource), `Invite`, `Version` and `Deployment` as separate resources if rollbacks should be plannable (today `Game` is both), and the hosts as components: `KubernetesHost` (Cloud Games' Deployment, RBAC, gVisor, as `infra/src/CloudGames.ts` has them), `FreeTier` (the default host and its grant), a Pterodactyl adapter. Each is a module of resources, none is privileged.

The token: the provider uses the CLI's `managerToken` (`MINEKUBE_API_TOKEN`, else the local admin token, else the `mk login` session), through `@minekube/cli/minekube-api`. In the build it moves to `@minekube/network` (or a small `@minekube/auth`) so the provider does not depend on the CLI, and becomes an account JWT after B(5).

## How `mk` wraps it

`mk` finds `alchemy.run.ts` in the project and runs Alchemy's CLI in-process from the project's own copy (as it loads `@minekube/vite/core` from the project today, because two copies of Effect share no values):

- `mk dev` → `alchemy dev --stage dev_<user>` plus what only `mk` has: the TUI, `mk server`, the client and the daemon. The TUI reads Alchemy's `--log-format json` events and the Game provider's reports. Without an `alchemy.run.ts`, `mk dev` runs a one-resource stack in memory (`Minekube.Game` on the dev network), so a project that is only a game needs no stack file.
- `mk deploy [stage]` → `alchemy deploy --stage <stage>`; `mk plan` → `alchemy plan`; `mk destroy` → `alchemy destroy`.
- `mk init` writes `alchemy.run.ts`, and no `vite.config.ts`.
- Power users run `alchemy` directly; same stack, same state.

What goes away: `minekube({ targets })` and `mk deploy`'s target resolution and upload (`apps/cli/deploy.ts`, `deploy-setup.ts`, the targets in `Config.ts`), `mk dev`'s own `onBuilt` deploy to fixed instances (`develop`'s `onBuilt` stays, the Game provider is its caller), `dev.join` (the stack's network and a `Rule` or invite for the dev server). `versions`, `deployments`, `rollback` and `undeploy` stay as API views and one-off operations, which are not desired state.

`minekube()`'s options all move to the stack: `bundles` to `Minekube.Game({ bundles })`, the platform versions to the host's `runs` (`Host.game(host)` fills them in; a bundle for a platform the host does not run does not compile), `targets` to the stack's `Game` per network and selector, `dev.join` to the stack's network, `instances` to `Instance`, `api` to the provider's URL. The plugin stays as the Game provider's build engine, made from those props (the spike does this). `mk server` and `mk types` then read the platform and version from the stack's host, not from `vite.config.ts`: the dev server is a host like any other (`DevServer`, whose local mode is `mk server`).

## Dev loop and stages

- **Stages are names**, as Alchemy has them: `dev_<user>` for `alchemy dev`, anything else by `--stage`. Local and remote are the API URL the stack uses (`MINEKUBE_API`), not different code.
- **Dev is a mode.** `alchemy dev` runs each resource's local provider: the Worker in workerd, the Game as a Vite watch that publishes each save. Against Minekube's API, the same command hot-loads into a staging network. `Alchemy.remote()` pins a resource to live in dev (a shared database, say).
- **Deploy is one build per resource**, idempotent: a second deploy with nothing changed is all noop.
- **Fast enough:** the plan is about 170 ms, a save to a new version about 30 ms after Vite's build.

## Local is a host too; the TUI is a view

The founder's line: local development uses the same reconcile loop as production. Much of it is CLI code today (`mk server`, `stop.ts`, `mk dev`'s orchestration); it becomes resources of a host provider that runs on this machine, a process or a Docker container, as `KubernetesHost` runs them on a cluster.

- **A stack change rebuilds what changed, and only that.** In `alchemy dev` as on a deploy: a new Paper build updates the `Paper` resource and the servers on it; Paper to Minestom is another platform, so the `Server` is replaced (`platform` is stable), its bundles are rebuilt for Minestom and the Deployment moves to the new server (its selector names it). The type check comes first: a Paper bundle class does not go onto a Minestom server, so the switch is a change of the game's code too, which the compiler points at.
- **Delete is graceful, in the provider.** The old server's delete is the host's stop: `save-all`, players sent to the new server through the network (the relay's transfer, as a server change is for a player today), then stop, then remove its directory or container. The same code on Kubernetes (the pod's preStop) and locally (the process's stdin, as `stop.ts` does now).
- **One host interface, many hosts.** `ProcessHost` (what `mk server` does now: download, EULA, `server.properties`, the runtime jar, a process), `DockerHost` (itzg's image, or ours), `KubernetesHost`, a panel's API. Each implements the `Files` and `Process` seam under `Minecraft.Server`; the stack picks one per stage.
- **The TUI is a view on Alchemy's dev session**, not an orchestrator: the resources and their states, the plan's diff of each change, each resource's logs (Alchemy's `--log-format json` events and the providers' reports), the server console. What `mk dev` starts and stops on its own today, the stack's resources do; tooling for Minekube builds on Alchemy's session the same way.

Not in this spike: the Paper to Minestom switch on a local host needs `ProcessHost` as a resource running real servers (the runtime jars built, GraalVM), which is `mk server`'s job until `mk server` becomes that provider; starting servers from the spike would be a second dev server. The pieces it rests on are in: `Server` replaces on another platform, Deployments follow the server by name, and the types refuse the mismatch.

## Where state lives

- **Local** (`Alchemy.localState()`, `.alchemy/`, gitignored): the default for `mk init` projects and dev stages.
- **Hosted:** a Minekube state service behind the API, built on Alchemy's HTTP state contract (`makeHttpStateStore`), so a team shares state with their Minekube login. Later; it is one more API resource, not a requirement.
- **Self-hosted:** `Cloudflare.state()` on their own account (as our infra uses), or any HTTP state store.
- The state is a cache of the API's truth: every Minekube resource's `read` asks the API, so a lost state is adopted again (the spike's Network was `adopted`).

## infra and the hub

- `infra/network.run.ts` adds `Minekube.providers({ api: api.url })`. `src/Hub.ts`'s `Alchemy.Action("HubTrust")` (an admin token minted in the stack) becomes `Minekube.Rule`, and the hub's bundle a `Minekube.Game` on the hub network. Cloud Games becomes the `KubernetesHost` component, and the free tier (`freeGrant`, `MINEKUBE_DEFAULT_HOST`) a `FreeTier` component that our stack uses like anyone's.
- Order: after B(1), as an admin-minted token for trust is exactly what account-owned hosts replace. Before, infra keeps its Action.
- `apps/platform/api/api.run.ts` stays (the API itself is the thing the Minekube provider calls).

## A codebase that grows

The founder's line: a project starts with one server and one game and may grow into many games, networks, servers and
more infrastructure, up to a hosting provider, and it stays code: a resource is a value, declared where it is used
and imported where others need it. Nothing in `@minekube/alchemy` fixes a layout; each step only moves code.

1. **One project.** The bundle, its network and its server in one stack, a resource inline or next to the runtime
   that binds it (friends: the network beside the Worker that trusts it).
2. **More games, one network.** Each game its own package with its bundle class, which names no network; the
   network in a module both import; one stack places them all (`Deployment` per game, `on` per server).
3. **More networks, more stacks.** A stack per network or per team, the shared parts (a network, a host's policy,
   a Worker) in packages of the monorepo. Another stack's outputs are read as Alchemy reads them:
   `yield* NetworkStack` (a Stack tag) or `Minekube.Network.ref("Play", { stack: "play" })`, re-read at every plan.
4. **A hoster.** Their hosts as stacks (`KubernetesHost`, `ProcessHost`, a panel), their policy (`Host.make`)
   published as a package their customers' stacks import, so a customer's server past it does not compile.

The hub and infra are steps 3 and 4 today: the hub's stack names Minekube's Cloud Games host, infra gives its grant and
the login role. Cloud Games is the general hosting system (the API's hosts, grants and instances, and the host software), not Minekube's service: Minekube's host is one host in it, and a self-hoster's host on the same software is an equal one. It is cut in three: each host's contract (what it runs and allows) is a package of that host's, made with `Host.make`: Minekube's is `@minekube/minekube-host` (`MinekubeHost`, named `cloud-games` at Minekube's API), a self-hoster's their own (`examples/own-cloud-games/host.ts`); the component that deploys a host into a cluster (`KubernetesHost`) ships with `@minekube/host-kubernetes`, for anyone's Kubernetes; each host's numbers and terms (a free share, sleep, lapse: grants and host config, off by default) stay with whoever runs it, Minekube's in `infra`.

## What else is modeled, and what is not

From the coordinator's review with the founder's question "what else must be represented".

Resources:
- **Volume**: world data outlives a Server; `destroy` keeps it by default (Alchemy's removal policy), and Snapshot and Backup build on it. The most important gap: without it a replaced server loses its world.
- **Secret**: what a bundle or server needs (a Discord key), as Alchemy's Secret and `Redacted`, reaching it through a binding, never as plain env.
- **Velocity.Bundle**: proxy bundles exactly as Paper's; the dev network's Velocity is a `Server` with the platform Velocity.
- **Client.Bundle** (Fabric): the client runtime's bundles on the same Version and Deployment path; how players get them is a question of its own.
- **Network entry and routing**: where a player lands on `<network>.<domain>` (a selector or an entry server), and wake on join, as props of Network or Server, not resources of their own.
- **Domain**: a network's own domain, once the API has it; `<network>.g.minekube.net` is the API's, no resource.
- **Host identity**: the account-owned host with OIDC or key enrollment (primitive 1), apart from `Host.make`'s policy and the Grant; without it hosts stay admin-only.
- **CI and agent identities**: a `Rule` with an OIDC issuer (GitHub Actions); no static token, no new resource. An example shows it.

Not resources:
- Accounts, teams, login: identity is a session or OIDC, not declared state.
- Player sessions and transfers: runtime state, not desired state.
- Billing and the free tier: policy as components that issue Grants, nothing built in.
- Telemetry, profiling, devtools, `mk share`: features of the dev session (the local host, the TUI). Alerts stay ops in our own stack, on the plain Kubernetes and Cloudflare providers.
- Legacy Connect (the plugin, connect.minekube.com, app.minekube.com): runs on untouched until there is a migration path.
- The website: plain Cloudflare resources already.
- Skills and templates: deliverables of the build, not resources: `mk init` writes an `alchemy.run.ts`, and the public minekube-games skill teaches the stack.

## API primitives, in order

1. **Hosts as account-owned identities** (Key or OIDC): a host answers a network's request with its grant, in named quantities (`memoryMiB`, `running`, `volumeMiB`), instead of an admin's `PUT …/hosts/:host`. Unblocks `Host.Grant` as the host's resource, Cloud Games as an unprivileged host and Pterodactyl.
2. **Network lifecycle:** `DELETE /v1/networks/:network` and `GET /v1/networks/:network` for everyone, admins included. Unblocks a clean `destroy` and plan.
3. **Network rules** `{ principal, can, selector, reference }`, with `join` as one `can`. `Minekube.Rule` takes them as they are; trust stays stated in code and enforced by the API.
4. **Spec envelope** `{ kind: "minecraft/v1", run }`, the host publishing its `run` schema: `Host.make` then reads it (generated, not handwritten), and the API validates against the granted host's schema.
5. **Account JWTs:** short-lived, scoped tokens for stacks and CI, replacing the CLI session and the static `MINEKUBE_API_TOKEN`.
6. **In-band host enrollment:** a host joins with one invite, so `KubernetesHost` needs no admin step.
7. **Network-independent versions:** the same digest uploaded once and deployed to staging and production (and to another person's network), so promoting is a new Deployment, not a new upload.

Each is a separate change with its own review (identity and writing-API changes get the independent review); the provider follows each one in the same change.

## Build order

Volume and Secret come in the first steps; the rest of the list above after the bindings, friends and `ProcessHost`.

1. Land the upgrade and the spike's package (commits below), with the public skill and website pages for friends (C).
2. `mk dev` / `mk deploy` / `mk plan` on the stack; remove targets, `dev.join` and `mk deploy`'s upload; `mk init` writes `alchemy.run.ts`. Tests: the CLI's against a stack in memory, `test:release` for the template.
3. API primitives 1 and 2, the provider with them; `Host.Grant` as the host's.
4. Components: `KubernetesHost` from `infra/src/CloudGames.ts`, `FreeTier`; infra and the hub on them.
5. Primitives 3 to 6 as they come.

## Risks

- **Alchemy is beta.** Breaking changes between betas (beta.88 changed the R2 binding's shape and the state store). Pin exact versions (the catalog does), upgrade deliberately, keep the provider small so a break is small.
- **State store versions move.** beta.88 wants v9; Alchemy's main is at v11. Each bump is a one-way write to the store: one person runs it at a deploy, with the exact version pinned everywhere first.
- **No `--json` for plan.** Agents read `--log-format json` events (`plan.resource.completed`); fine, but not a stable schema yet. `mk plan` should print its own stable JSON from those events.
- **Local providers run in Alchemy's sidecar**, a second process: logs go through Alchemy (`session.note` does not exist there; the Game logs instead), and a crash there is Alchemy's to report.
- **Two Effect copies:** the provider runs in the stack's process with the project's Effect; `mk` must keep loading Alchemy from the project, never bundling its own.
- **A Worker's URL is unknown before it exists** (D): stacks need a domain or a second deploy for self-referencing values.
