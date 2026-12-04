# Minekube Games

Read [the runtime decision](docs/runtime.md) before touching game code or the Paper runtime, and [the Games vision](docs/minekube-games.md) for product direction.

## Rules that do not change

- **No feature code on the JVM.** `apps/paper-runtime` is mechanism only: host JS, load and swap bundles, own listeners and tasks, keep JS on the server thread. If a game feature seems to need Kotlin or Java, stop and report the runtime gap; close it generically for every game. Never add a listener, data class, action, command, or plugin for one feature.
- **The server's API is the contract.** Games call Paper objects directly through the types generated from its jars (`packages/paper`). Keep native names. No renaming, projection, or cross-backend layer.
- **Games are Effect.** Register through `Game.on` and Effects scoped to the game, so a reload releases everything. Use Bun, TypeScript, and the official `effect` and `effect/ui`.
- **One dev server, hot reload.** `mk server` runs the only local server in `.dev/server`; `mk dev examples/<game>` installs on save. Never start a second server. Restart only for a runtime JAR change, and say so first.
- **Delete superseded code.** Nothing is released. No `Legacy`, `Compat`, or alias layers.
- When the user corrects a principle, add it here or to the nearest `AGENTS.md` in the same change.

## Verify

- `bun run check` for TypeScript, `bun test` where tests exist.
- `apps/paper-runtime`: `./gradlew jar generateTypes` with the repo's `mise` Java (GraalVM). Regenerate types after changing the Paper version.
- Game behavior: install with `mk dev` on the running server and check it in game on the same connection.
