---
name: minekube-games
description: Build, test, and debug a Minekube game or proxy bundle, Minecraft gameplay and proxy behavior written in TypeScript with Effect UI against the Paper server's or the Velocity proxy's own API, hot-reloaded while players stay connected, recorded, and replayable. Use when creating or changing the game's or the proxy bundle's rules, its Paper or Velocity events and Commands, its tests or recordings, or when finding out why it behaves as it does on the dev server or dev network.
---

# Minekube games

Your game is TypeScript and Effect UI that runs inside a Paper server. The Minekube runtime on the server hosts your bundle and swaps it on every save, without a restart. You call Paper's real classes, typed from the server's own jars. Every revision records what happened as a message log, which your tests replay and the Effect UI devtools show live.

## Rules

- **Paper's API as it is.** Use its classes, names, and overloads directly. Don't wrap or rename them.
- **The Effect way.** Game code is plain Effect code; the SDK only adds what Effect has no concept for (Paper events, commands, permissions). Time is a `Schedule` in a Subscription the Model asks for only while it matters ([timers](references/game-structure.md#timers-and-countdowns)); things to clean up (entities, boss bars, tasks) are `Effect.acquireRelease` in the revision's `Scope`; data is `Schema`, settings `Config`, services `Layer`, expected failures typed errors. Tests drive time with `TestClock` or a Story's `subscription` step.
- **Rules without the server.** The rules module imports no Java, so it runs in Bun under Stories and replays. Paper appears only in `src/game.ts`, which reads the world and calls Paper, nothing more: areas, distances, thresholds and every other decision are pure functions in the rules module, tested in Bun ([game structure](references/game-structure.md#decisions-belong-to-the-rules)).
- **Messages are data.** Use the generated Schemas from `@minekube/paper-types/schemas` for Java values such as player UUIDs and enums. Never write your own Schema for a Paper type.
- **No plugin code.** If something cannot be done through the server's API from TypeScript, name the missing capability and report it to Minekube instead of working around it.
- **One dev server.** Reuse the running one; your game reloads on save. Its ports depend on the dev slot ([dev loop](references/dev-loop.md#ports-and-dev-slots)): read them from what `mk server` and `mk dev` print, never assume 25569.
- **Only the world survives.** A save, a restart after a failure and a sleeping server each start the game from `init` with a fresh Model; blocks and entities stay ([what survives](references/game-structure.md#what-survives)).
- **Stack, CLI or API, the same thing.** Whatever you do with `mk` is a call to the Minekube API, and what belongs to the project is declared in its Alchemy stack, `alchemy.run.ts` (network, servers, routes, bundles and where they run). The stack and your code share one model, the API's requests: `Minekube.Instance` takes the same request `Instances.ensure` does. Prefer the stack for what should stay true; use `mk` or the API for one-off actions.
- **Measure, don't guess.** When a game is slow (the slow-call warning, a handler, tick or render that feels slow, something heavy before a deploy), run `mk profile run`, read where the time goes in your TypeScript, change that, and measure again ([measuring](references/dev-loop.md#measuring-where-the-time-goes)).
- **Local first.** `mk dev` is `alchemy dev` and always runs against the local Minekube API of its slot. `mk deploy`, `mk plan` and `mk destroy` go to Minekube's API unless `--api` or `MINEKUBE_API` names another (`Minekube.providers({ api })` in the stack too): `local` for the one on this machine (`mk api`), or a URL. Try a deploy with `--api local` before deploying to Minekube's.

## Your project

| Path | Holds |
|---|---|
| `alchemy.run.ts` | The project's stack: the network (`Minekube.Network`), its servers (`Minekube.Instance`, spec from `Paper.spec` or `Minestom.spec`, [managed instances](references/instances.md)), where players land (`Minekube.Route`), and `Minekube.Deployment`s that say which bundles run where ([deploying](references/deploy.md)) |
| `src/<Name>.ts` | the rules: `Component.define(...).logic(...)` and the Command declarations |
| `src/game.ts` | the server half: Paper events to messages, Command implementations, `export default Paper.make(...)` |
| `src/sleep.ts` | `sleepWhenEmpty`: the server stops itself once empty for 10 minutes and the next login wakes it ([instances](references/instances.md#sleep-when-empty)) |
| `src/<Name>.test.ts` | Stories and recording replays |
| `recordings/*.ndjson` | real sessions from the server, replayed by the tests |
| `proxy/<Name>.ts`, `proxy/velocity.ts`, `proxy/<Name>.test.ts` | a proxy bundle for the Velocity proxy, built the same way ([proxy bundles](references/proxy-bundles.md)) |
| `recordings/proxy/*.ndjson` | real sessions from the proxy, replayed by the proxy bundle's tests |
| `types/paper`, `types/velocity` | `@minekube/paper-types` and `@minekube/velocity-types`: the types of the Paper and Velocity versions the stack names, generated by `mk types` (and `mk dev` first) from those builds' jars; only `package.json` is yours, don't edit the rest |

## Workflow

1. **Start the dev server**: `mk dev` starts it unless one runs, and stops it again when it ends; `mk server` in its own terminal keeps one running ([dev loop](references/dev-loop.md)).
2. **Write the rules**: Model, messages, `update`, Commands as declarations. Test them with `story` from `@minekube/paper/testing` and `Story.explore` ([testing](references/testing.md)).
3. **Write the server half**: `Paper.component(logic).make({ subscriptions })` with `Paper.event(...)` and `Paper.command(...)`, and a layer per Command that calls Paper ([game structure](references/game-structure.md), [Paper from TypeScript](references/paper-api.md)).
4. **Install and play**: `mk dev` reinstalls on every save and prints where to join. Read what happened in the devtools (the address `mk dev` prints), or through the `effect-ui` MCP server of `.mcp.json`: `list_sessions`, `list_entries`, `get_chain`, `get_state`, `diff_state`. Run server commands (`op`, `tp`, `time set day`) with `mk server exec <command>`.
5. **Keep the evidence**: copy a recording that shows the behavior into `recordings/` (`mk dev` names the newest played one when it stops). From then on the tests replay it through your current rules.
6. **Measure when it is slow**: `mk profile run`, then do the slow thing; it prints the hottest functions with your TypeScript names ([measuring](references/dev-loop.md#measuring-where-the-time-goes)).
7. **Verify**: `bun run check` and `bun test`.

## References

- [references/game-structure.md](references/game-structure.md): the two halves of a game with a complete example, Commands, events, lifetime across reloads.
- [references/paper-api.md](references/paper-api.md): calling Paper from TypeScript: classes, events, null, numbers, collections, exceptions and resources (`Jvm`), generated Schemas, threads, timers, available globals.
- [references/testing.md](references/testing.md): Stories, `explore`, recordings and replays, devtools and MCP.
- [references/dev-loop.md](references/dev-loop.md): the commands, the server log, what each runtime message means, and `mk profile`: measuring where a game spends its time.
- [references/proxy-bundles.md](references/proxy-bundles.md): proxy bundles: the dev network (`mk server --network`) and its ports, how a save swaps the bundle, `Velocity.command`, `Velocity.event` and its `result`, threads.
- [references/minestom.md](references/minestom.md): games on Minestom: the project, worlds as the game's own Instances, the SDK, threads, collections and constants, running it.
- [references/deploy.md](references/deploy.md): the stack, a first deploy, and deploying to a network: `mk plan`, `mk deploy`, stages, versions, deployments, rollback, against the local Minekube API first.
- [references/instances.md](references/instances.md): servers on demand: `Instances` (ensure, ready, watch, stop), the spec, servers declared in the stack, sleeping when empty (`sleepWhenEmpty`), refusals, `mk instances` and `mk hosts`.
- [references/production.md](references/production.md): running the game for players: a network at `<network>.g.minekube.net`, where its servers run (Minekube Cloud, your machine, your own servers), and `mk deploy`.
