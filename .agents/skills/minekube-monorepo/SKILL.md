---
name: minekube-monorepo
description: Work on the Minekube Games platform in the Minekube monorepo itself, the Paper runtime plugin, the type and Schema generator, the @minekube/games SDK, the mk CLI and its project template, the example games, and the public minekube-games skill. Use for any change in this repository, including example games, and when verifying or debugging the platform on the local dev server.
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
| `apps/paper-runtime` | Paper plugin (Kotlin) and the generator (`src/typegen`) | GraalJS hosting, bundle load and swap, listener and task ownership, threading, host access; `generateTypes` |
| `packages/paper` | generated, never edited | `paper.d.ts` (types), `schemas.ts` (data only: Effect Schemas and the `Conversions` table) |
| `packages/games` | the SDK games import | `Game`, `Minecraft`, `Paper`, `Recording`, `ServerHost`, `fromJava`/`toJava` (generic, driven by `Conversions`), the `prelude` (Web globals), `testing` |
| `tools/minekube-cli` | `mk` | `server`, `dev`, `init`, `check`; devtools relay, RCON, status ping; `template/` for new projects, including the public skill |
| `examples/*` | reference games | each one is a complete, tested game with recordings |
| `apps/paper-runtime/test` | runtime contract tests | the probe game and `runtime.e2e.ts` |
| `docs/` | decisions and proposals | `runtime.md`, `craftless.md` |
| `vendor/` | pinned upstream checkouts (Gate, Geyserite, Connect) | read only; not part of our checks |

## Commands from the checkout

`mk` is `bun tools/minekube-cli/cli.ts` (or `mk` after `bun link --cwd tools/minekube-cli`).

| Command | Does |
|---|---|
| `mise exec -- mk server` | The one dev server in `.dev/server`: builds and installs the runtime, runs Paper on 25569, RCON on 25575 (password in `server.properties`), devtools on 4774. |
| `mk dev examples/<game>` | Installs and watches a game and the SDK sources. |
| `./gradlew jar generateTypes` in `apps/paper-runtime` | Builds the plugin and regenerates `packages/paper`. Use the `mise` Java (GraalVM). |
| `bun run check` | Typecheck. |
| `bun run test` | Stories and recording replays of `examples` and `packages`. Runs in CI, with a project fresh from `mk init`. |
| `bun run test:e2e` | Runtime contract tests against the running dev server, over RCON and the status ping. Local only, CI has no server. |
| `bun run build` | The web app. |

Before starting a server, check whether 25569 is listening. Restart only for a new plugin jar or a `server.properties` change, and say so first.

## Changing each part

**Runtime (`apps/paper-runtime`).** Mechanism only (see its `AGENTS.md`). One jar for Paper 1.21 and newer: it compiles against the oldest supported API to Java 21 bytecode, so API that only newer servers have fails the build. A change is a guarantee for every game: add a case to `test/runtime.e2e.ts` that shows it, with the probe game as the only game. After a new jar, restart the dev server and run `bun run test:e2e`.

**Generator (`src/typegen`).** Change the generator, never `packages/paper`. It generates from the build pinned in `gradle.properties` (the dev server's too); `@minekube/paper` is the only version-specific package, and `@minekube/games` takes it as a peer dependency. Changing the pin: edit `gradle.properties`, regenerate, typecheck, restart the dev server (`mk server` downloads the pinned build), `bun run test:e2e`. Regenerate and commit both files; CI fails on drift. Value types get Schemas by kind: `UUID`, enums (constant names), registry types (their key, found through the `RegistryKey` fields; converted with the server's registry). The generator emits data only: Schemas and a `Conversions` table. The conversion code is generic TypeScript in `packages/games/src/Values.ts`; never write TypeScript logic into the generator's output. A missing Schema belongs here, generated for every type of its kind; `runtime.e2e.ts` checks the conversions on the server. Never add a handwritten Schema for a Paper type to the SDK or a game.

**SDK (`packages/games`).** Keep it small and close to Effect UI. A missing Web global goes into the `prelude`, backed by the JDK, for every game. Anything a game sees changes the public skill.

**CLI and template (`tools/minekube-cli`).** `mk init` copies `template/` (the file list in `cli.ts`) and the public skill, packs `packages/games` and `packages/paper` into the project's `vendor/`, and runs `bun install`. The template is a standalone project, outside the root typecheck and tests. Verify it as a user gets it: `mk init` into the scratchpad, then `bun run check`, `bun test`, and `mk dev .` there (CI runs the first three). Uninstall the test game afterwards by deleting it from `.dev/server/plugins/MinekubeGames/games/`.

**Example games (`examples/*`).** Write them exactly as a game developer would, following the public skill; they are its proof. Keep at least one recording with `Update` entries per game. If an example needs something the public skill doesn't describe, fix the platform or the skill, not the example.

## The public skill

`tools/minekube-cli/template/.agents/skills/minekube-games` is written for a game developer in their own project:

- Paths are the project's (`src/`, `recordings/`), commands are `mk …`. No monorepo paths, Gradle, generator, or runtime internals.
- Where a developer hits a platform gap, the skill says to report it. Fixing it is this repo's job.
- Change it in the same commit as the behavior it describes, and check every claim against the code (runtime messages, options, MCP tool names).

## Verify a platform change end to end

1. `bun run check`, `bun run test`.
2. Runtime or SDK changed: `bun run test:e2e` on the dev server.
3. Behavior a player sees: `mk dev examples/<game>`, play it, read the session in the devtools or over MCP (`.mcp.json`). For now a scripted client lives outside the repo; Craftless is the plan ([docs/craftless.md](../../../docs/craftless.md)).
4. Generator changed: `git diff --stat packages/paper` shows only what you meant.

## Known gaps

- The SDK is not published. A project gets it packed from the checkout at `mk init` and keeps that version; there is no update command yet. The repo is private, so per-commit package URLs (pkg.pr.new) are not available. Switching to npm changes only the template's dependency specifiers.
- `mk` runs from a checkout, and `mk server` / `mk dev` use its `.dev/server`.
- The first handler calls after a reload exceed 10 ms while the JIT warms up.
