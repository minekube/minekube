---
name: minekube-games
description: Build, test, and debug a Minekube game or proxy bundle, Minecraft gameplay and proxy behavior written in TypeScript with Effect UI against the Paper server's or the Velocity proxy's own API, hot-reloaded while players stay connected, recorded, and replayable. Use when creating or changing the game's or the proxy bundle's rules, its Paper or Velocity events and Commands, its tests or recordings, or when finding out why it behaves as it does on the dev server or dev network.
---

# Minekube games

Your game is TypeScript and Effect UI that runs inside a Paper server. The Minekube runtime on the server hosts your bundle and swaps it on every save, without a restart. You call Paper's real classes, typed from the server's own jars. Every revision records what happened as a message log, which your tests replay and the Effect UI devtools show live.

## Rules

- **Paper's API as it is.** Use its classes, names, and overloads directly. Don't wrap or rename them.
- **Rules without the server.** The rules module imports no Java, so it runs in Bun under Stories and replays. Paper appears only in `src/game.ts`.
- **Messages are data.** Use the generated Schemas from `@minekube/paper-types/schemas` for Java values such as player UUIDs and enums. Never write your own Schema for a Paper type.
- **No plugin code.** If something cannot be done through the server's API from TypeScript, name the missing capability and report it to Minekube instead of working around it.
- **One dev server.** Reuse the running one; your game reloads on save.
- **Config, CLI or API, the same thing.** Whatever you do with `mk` is a call to the registry's HTTP API, and what belongs to the project is declared in `vite.config.ts` (bundles, targets, `registry`, `dev.join`). Prefer the config for what should stay true; use `mk` or the API for one-off actions.
- **Local first.** `mk dev` talks to no Minekube API, and every deploy command goes to the registry on this machine (`mk registry`) unless `registry` in `vite.config.ts`, `MINEKUBE_REGISTRY` or `--registry` names another. Try a deploy against the local registry before pointing it at Minekube's.

## Your project

| Path | Holds |
|---|---|
| `vite.config.ts` | `minekube({ bundles, targets })`: the bundles the project builds (name, platform, entry) and where `mk deploy` sends them ([deploying](references/deploy.md)) |
| `src/<Name>.ts` | the rules: `Component.define(...).logic(...)` and the Command declarations |
| `src/game.ts` | the server half: Paper events to messages, Command implementations, `export default Paper.make(...)` |
| `src/<Name>.test.ts` | Stories and recording replays |
| `recordings/*.ndjson` | real sessions from the server, replayed by the tests |
| `proxy/<Name>.ts`, `proxy/velocity.ts`, `proxy/<Name>.test.ts` | a proxy bundle for the Velocity proxy, built the same way ([proxy bundles](references/proxy-bundles.md)) |
| `recordings/proxy/*.ndjson` | real sessions from the proxy, replayed by the proxy bundle's tests |
| `types/paper`, `types/velocity` | `@minekube/paper-types` and `@minekube/velocity-types`: the types of your dev server's Paper and dev proxy's Velocity, written by them and copied here by `mk dev .`; only `package.json` is yours, don't edit the rest |

## Workflow

1. **Start the dev server** with `mk server` in its own terminal, unless one is already running ([dev loop](references/dev-loop.md)).
2. **Write the rules**: Model, messages, `update`, Commands as declarations. Test them with `Story` and `Story.explore` ([testing](references/testing.md)).
3. **Write the server half**: `Paper.component(logic).make({ subscriptions })` with `Paper.event(...)`, and a layer per Command that calls Paper ([game structure](references/game-structure.md), [Paper from TypeScript](references/paper-api.md)).
4. **Install and play**: `mk dev .` reinstalls on every save. Read what happened in the devtools at `http://127.0.0.1:4774`, or through the `effect-ui` MCP server: `list_sessions`, `list_entries`, `get_chain`, `get_state`, `diff_state`.
5. **Keep the evidence**: copy a recording that shows the behavior into `recordings/`. From then on the tests replay it through your current rules.
6. **Verify**: `bun run check` and `bun test`.

## References

- [references/game-structure.md](references/game-structure.md): the two halves of a game with a complete example, Commands, events, lifetime across reloads.
- [references/paper-api.md](references/paper-api.md): calling Paper from TypeScript: classes, events, null, numbers, collections, exceptions and resources (`Jvm`), generated Schemas, threads, timers, available globals.
- [references/testing.md](references/testing.md): Stories, `explore`, recordings and replays, devtools and MCP.
- [references/dev-loop.md](references/dev-loop.md): the commands, the server log, and what each runtime message means.
- [references/proxy-bundles.md](references/proxy-bundles.md): proxy bundles: the dev network (`mk server --network`) and its ports, how a save swaps the bundle, `Velocity.command`, `Velocity.event` and its `result`, threads.
- [references/deploy.md](references/deploy.md): `vite.config.ts`, `mk build`, and deploying to a network: `mk deploy`, versions, deployments, rollback, against the local registry first.
- [references/production.md](references/production.md): running the game on a real server: an Akua cluster, the `akua-paper-server/` Package as the starting point, making it yours, and where the game's bundle goes.
