---
name: minekube-games
description: Build, test, and debug Minekube games, Minecraft gameplay written in Effect UI against the Paper server's own API, hot-reloaded on a running server, recorded, and replayable. Use when creating or changing a game, its Stories or recordings, the @minekube/games SDK or the Paper runtime, or when finding out why a game behaves as it does on a dev server.
---

# Minekube games

A game is TypeScript and Effect UI that runs inside a Paper server. The Minekube runtime plugin hosts each game's bundle in GraalJS and swaps it on every save, without a restart. Games call Paper's real classes; the TypeScript types and the Effect Schemas for Paper values are generated from the server's jars. Every revision records its message log, which replays in tests and shows live in the Effect UI devtools.

## Rules

- **No JVM code for a game.** If something seems to need Kotlin, Java, or a plugin, it is a runtime gap: name it and close it generically in the runtime or the generator, for every game.
- **Paper's API is the contract.** Use its classes, names, and overloads as they are. No wrappers, renames, or cross-server layers.
- **Generated, not handwritten.** Types come from `@minekube/paper`, Schemas for Java values from `@minekube/paper/schemas`. A missing one means extending the generator.
- **Rules are host-free.** The rules module imports no Java, so it runs in Bun under Stories and replays. Paper only appears in the server half.
- **One dev server.** Reuse the running one; reload instead of restarting.

## Workflow

1. **Server running?** `mk server` in its own terminal (see [dev loop](references/dev-loop.md)). It also serves the devtools at `http://127.0.0.1:4774`.
2. **Write the rules** as `Component.define(...).logic(...)`: Model, messages, `update`, Commands as declarations. Test them with `Story` and `Story.explore` ([testing](references/testing.md)).
3. **Write the server half**: `Minecraft.component(logic).make({ subscriptions })` with `Game.event(...)`, and a layer per Command that calls Paper ([game structure](references/game-structure.md), [Paper from TypeScript](references/paper-api.md)).
4. **Install and play**: `mk dev <game>` reinstalls on every save. Read what happened in the devtools, or through the `effect-ui` MCP server: `list_sessions`, `list_entries`, `get_chain`, `get_state`, `diff_state`.
5. **Keep the evidence**: copy a recording that shows the behavior into `recordings/`. The tests replay it through the current rules from then on.
6. **Verify**: typecheck, `bun test`, and in the Minekube repo `bun run test:e2e` when the runtime changed.

## References

- [references/game-structure.md](references/game-structure.md): the two halves of a game, a complete example, Commands, events, lifetime.
- [references/paper-api.md](references/paper-api.md): calling Paper from TypeScript: `Java.type`, events, nullability, number conversion, collections, generated Schemas, threads, available Web APIs.
- [references/testing.md](references/testing.md): Stories, `explore`, recordings and `Story.fromLog`, runtime tests, devtools and MCP, tests from a player's view.
- [references/dev-loop.md](references/dev-loop.md): commands, files, logs, and what each runtime message means.

In the Minekube monorepo, `examples/launcher` is the complete, tested reference game, and `docs/runtime.md` records why the runtime works this way.
