# Minekube

Minekube is rebuilt here from an empty tree. Its architecture is a typed graph, not prose: [`architecture/src/minekube.ts`](architecture/src/minekube.ts) holds every principle, decision, building block, feature and retired concept, and how they relate.

- Change a decision there first. The type checker refuses a graph that names a missing node, leaves a feature unrealized or lets a block use a higher layer; `Laws` refuses cycles, unused or ungoverned blocks, features on nothing that runs, settled contradictions and retired paths kept unchanged, blocks outside their layer's folder.
- Build in the order `bun run architecture` prints, and only what it lists as buildable now: everything else waits on a decision that is proposed or open.
- What is still ideal comes back from the old tree (`OldTree` in the graph), one block at a time, with its path in the block's `origin`.
- Every block lives where its `at` says, laid out and named as Effect's repo is: the core package `minekube` (as `effect`), a package per platform or outside dependency in a family folder that names it (`packages/platform/paper` is `@minekube/platform-paper`, as `@effect/platform-bun`), a module (a PascalCase file, `src/Statement.ts`) per concept, platform modules prefixed (`PaperServer.ts`). A package's name follows from its folder (`Report.packageName`). Rust in `crates/`, Kotlin in `runtimes/`, TypeScript libraries in `packages/`, services as extensions in `services/`, deployments in `deployments/`. A folder exists only once its block's code does, never empty ahead of it; its README is then generated from the graph by `bun run architecture --scaffold`, and a test fails when one is stale.

`bun run check` and `bun run test` before handing off.
