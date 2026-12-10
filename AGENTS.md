# Minekube

Minekube is rebuilt here from an empty tree. Its architecture is a typed graph, not prose: [`architecture/src/Minekube.ts`](architecture/src/Minekube.ts) holds every principle, decision, building block, feature and retired concept, and how they relate.

- Change a decision there first. The type checker refuses a graph that names a missing node, leaves a feature unrealized or lets a block use a higher layer; `Laws` refuses cycles, unused or ungoverned blocks, features on nothing that runs, settled contradictions and retired paths kept unchanged, blocks outside their layer's folder.
- Work from the front `bun run architecture --next [milestone or feature]` prints, read from the tree: a block is built when its folder holds code, a feature done when its acceptance passes. Nothing is ticked off by hand.
- Outside in (the decision `testing`): a feature starts with its story, its acceptance at the user's boundary, in `acceptance/<feature id>.test.ts`, marked `it.effect.fails` until it works; then its blocks, test by test. A fact about others' code is a learning test, and its finding says `Tested`.
- A feature is done when it is accepted and documented: a docs page on the website names it in its front matter (`covers: [featureId]`); `--next` lists `document` until one does, and a test refuses a `covers` id the graph lacks.
- The tree keeps Effect's shape, and a test checks every file (`architecture/src/Layout.ts`): each lives where a block's `at` places it, or in `architecture/` or `acceptance/`; folders lowercase; modules PascalCase in `src/`, implementation camelCase in `src/internal/` (closed by `"./internal/*": null`); a module's tests in `test/<Module>.test.ts`, an Effect UI component's beside it as `.story`, `.scene`, `.play` tests and `.cases.ts`; a feature's acceptance in `acceptance/<feature id>.test.ts`. A new place is a block in the graph first. Each folder's brief repeats its rules.
- Tests are `it.effect` from `@effect/vitest`, run by `bun run test` (Vitest on Bun). Code reaches a platform through Effect's module for it (`@effect/platform-bun`, `HttpClient`, `Socket`, `FileSystem`), never `Bun.*` or `Effect.promise`: lint refuses both.
- What is still ideal comes back from the old tree (`OldTree` in the graph), one block at a time, with its path in the block's `origin`.
- Every block lives where its `at` says, laid out and named as Effect's repo is: the core package `minekube` (as `effect`), a package per platform or outside dependency in a family folder that names it (`packages/platform/paper` is `@minekube/platform-paper`, as `@effect/platform-bun`), a module (a PascalCase file, `src/Capability.ts`) per concept, platform modules prefixed (`PaperServer.ts`). A package's name follows from its folder (`Report.packageName`). Rust in `crates/`, Kotlin in `runtimes/`, TypeScript libraries in `packages/`, services as extensions in `services/`, our own Alchemy stack in `stacks/` (`stacks/minekube`, with our entry program, hub and website in it). Every block's folder holds an `AGENTS.md` (with its `CLAUDE.md`) whose brief is generated from the graph by `bun run architecture --scaffold`: what the block is, its package, what it may use, what comes back from the old tree, what governs it and what it waits on. Notes particular to the folder go below the brief, by hand; a test fails when a brief is stale.

`bun run check` and `bun run test` before handing off.

## How a decision is made

Every good decision in this graph came from asking "is there something better?" again and again, until a round found nothing. Do that yourself, before anyone has to ask.

1. **Learn first.** What does the old tree do, its tests included? What do the standard, iroh, Effect and Kubernetes do? Read their code or docs; a claim you rely on becomes a finding, and a test where it is cheap.
2. **Lay out the options** with their trade-offs and recommend one.
3. **Challenge it, round after round,** until a round changes nothing. Ask every time:
   - Is there a standard for this (PROXY protocol, RuntimeClass, SPIFFE, OAuth device flow, OpenTelemetry)? Then use it, not a format of ours.
   - Can a concept go (fewer concepts)? Is this the same thing as something we already have, under another name?
   - Is it policy? Then it is the operator's code, and ours is only the mechanism (who isolates, who routes, who hosts).
   - Does it hold without a person: autoscaling, a new platform version, a thousand servers?
   - Does it force one shape on everyone (one game per server, one runtime, one provider)? Then it is too narrow.
   - What does it lock in? Formats others store or speak (DNS records, capabilities, releases, wire headers) must be right before they ship; everything else can change.
   - Does it still hold for another game, another host, someone's fork, a laptop offline?
4. **Record it** in the graph: open, proposed (`settled: false`) or, once the user agrees, decided, with the options you rejected and why, and what would reopen it (`revisitWhen`).
5. **Build only what a milestone needs.** `bun run architecture --next launch` lists the decisions its scope still waits on before anything else.

## The tree

Where every block lives, from the graph (`at`).

<!-- tree: generated by `bun run architecture --scaffold`, do not edit -->
```
crates/
  jvm/                           JVM connector · jvmConnector (1)
    src/
      rollout.rs                 Rollout · rollout (1)
  minekube/                      Rust core · rustCore (1)
  node/                          mk node · node (1)
examples/                        Examples · examples (4)
packages/
  alchemy/                       Alchemy config · @minekube/alchemy · alchemy (2)
  cli/                           mk · @minekube/cli · cli (3)
  host/                          Host agent · @minekube/host · hostAgent (1)
  mcp/                           Agent tools · @minekube/mcp · agentTools (3)
  minekube/                      Core · minekube · core (2)
    src/
      Capability.ts              Capabilities · capabilities (2)
      HttpSignature.ts           HTTP identity · httpIdentity (2)
      Presence.ts                Presence · presence (2)
      Release.ts                 Releases · release (2)
      Transfer.ts                Transfer · transfer (2)
  oxlint/                        Lint rules · @minekube/oxlint · lint (2)
  platform/
    client/                      Client platform · @minekube/platform-client · platformClient (2)
    jvm/                         JVM platform · @minekube/platform-jvm · platformJvm (2)
    minestom/                    Minestom platform · @minekube/platform-minestom · platformMinestom (2)
    paper/                       Paper platform · @minekube/platform-paper · platformPaper (2)
    velocity/                    Velocity platform · @minekube/platform-velocity · platformVelocity (2)
  renderer/                      Renderer · @minekube/renderer · renderer (2)
  types/
    minecraft/                   Platform types · @minekube/types-minecraft · platformTypes (2)
    minestom/                    Platform types · @minekube/types-minestom · platformTypes (2)
    paper/                       Platform types · @minekube/types-paper · platformTypes (2)
    velocity/                    Platform types · @minekube/types-velocity · platformTypes (2)
runtimes/
  core/                          Runtime core · runtimeCore (1)
    src/
      main/
        kotlin/
          com/
            minekube/
              runtime/
                Forwarding.kt    Forwarding · forwarding (1)
                Permissions.kt   Permissions · permissions (1)
                Workers.kt       Worker platform · workerPlatform (1)
  fabric/                        Fabric runtime · fabricRuntime (1)
  minestom/                      Minestom runtime · minestomRuntime (1)
  paper/                         Paper runtime · paperRuntime (1)
  typegen/                       Type generator · typeGenerator (1)
  velocity/                      Velocity runtime · velocityRuntime (1)
services/
  hosting/                       Hosting · @minekube/hosting · hosting (3)
    src/
      FreeTier.ts                FreeTier policy · freeTier (3)
  iam/                           IAM · @minekube/iam · iam (3)
    src/
      Mojang.ts                  Mojang adapter · mojangAdapter (3)
      Oidc.ts                    OIDC adapter · oidcAdapter (3)
  parties/                       Parties · @minekube/parties · parties (3)
  storage/                       Storage · @minekube/storage · storage (3)
  subdomains/                    Subdomains · @minekube/subdomains · subdomains (3)
stacks/
  minekube/                      Minekube's stack · minekubeDeployment (4)
    dashboard/                   Dashboard · dashboard (4)
    entry/                       Entry · entry (4)
    hub/                         Hub · hub (4)
    website/                     minekube.com · website (4)
```
<!-- /tree -->
