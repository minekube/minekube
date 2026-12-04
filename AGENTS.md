# Minekube Games

Use [the `minekube-games` skill](.agents/skills/minekube-games/SKILL.md) for building, testing, and debugging games: it is the one place for how games work, and `mk init` ships it into new game projects. Read [the runtime decision](docs/runtime.md) for why, and [the Games vision](docs/minekube-games.md) for product direction.

The skill lives in `.agents/skills/` (`.claude/skills/` links to it). When a principle or API changes, update the skill and its references in the same change.

## Rules that do not change

- **No feature code on the JVM.** `apps/paper-runtime` is mechanism only: host JS, load and swap bundles, own listeners and tasks, keep JS on the server thread. If a game feature seems to need Kotlin or Java, stop and report the runtime gap; close it generically for every game. Never add a listener, data class, action, command, or plugin for one feature.
- **The server's API is the contract.** Games call Paper objects directly through the types generated from its jars (`packages/paper`). Keep native names. No renaming, projection, or cross-backend layer.
- **Generated, not handwritten.** Types and Effect Schemas for Paper values (`java.util.UUID`, enums) come from the generator (`@minekube/paper/schemas`). If a game needs a Schema for a Java type that is missing, extend the generator, never write it by hand in a game or the SDK.
- **Games are Effect UI.** Rules live in a host-free `logic` component (no `Java.type`), the server half finishes it with `Minecraft.component(logic)`, `Game.event` subscriptions and Command layers that call Paper. Everything is scoped to the revision, so a reload releases it. Use Bun, TypeScript, and the official `effect` and `effect/ui`.
- **One dev server, hot reload.** `mk server` runs the only local server in `.dev/server`; `mk dev examples/<game>` installs on save. Never start a second server. Restart only for a runtime JAR or `server.properties` change, and say so first.
- **Delete superseded code.** Nothing is released. No `Legacy`, `Compat`, or alias layers.
- When the user corrects a principle, add it here or to the nearest `AGENTS.md` in the same change.

## Verify

- `bun run check` and `bun run test` (Stories and recorded-session replays; also in CI).
- `bun run test:e2e` with `mk server` running: what the runtime promises every game (install, reload, reject, threads, uninstall).
- `apps/paper-runtime`: `./gradlew jar generateTypes` with the repo's `mise` Java (GraalVM). Regenerate after changing the Paper version or the generator; CI fails on drift.
- Game behavior: install with `mk dev`, play it, and read the session in the Effect UI devtools (`http://127.0.0.1:4774`, or MCP via `.mcp.json`). Copy a recording that shows the behavior to `examples/<game>/recordings/` so it replays in `bun run test`.
- Tests from a player's view go through Craftless ([plan](docs/craftless.md)), not Mineflayer.
- Effect packages are exempt from the 3-day minimum release age in `~/.bunfig.toml`; everything else waits.
