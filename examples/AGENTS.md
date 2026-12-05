# Example games

Write these exactly as a game developer would, following the public [`minekube-games` skill](../tools/minekube-cli/template/.agents/skills/minekube-games/SKILL.md). They prove it. `launcher` is the complete reference.

- Each folder is one game; the folder name is the installed game id. `src/game.ts` default-exports `Game.make(...)`.
- Split a game in two: `src/<Name>.ts` holds the rules as `Component.define(...).logic(...)` with no `Java.type`, so Stories and replays run in Bun; `src/game.ts` finishes it with `Minecraft.component(logic)`, turns Paper events into messages with `Game.event`, and implements the Commands with Paper calls.
- Messages and Command args carry data. Use the generated `Schemas` from `@minekube/paper/schemas` for Java values (`java.util.UUID`, enums, registry types) and convert with `fromJava` / `toJava` from `@minekube/games`.
- Test the rules with `Story` and `Story.explore` in `src/*.test.ts`. Keep real sessions in `recordings/*.ndjson`; the test replays each through today's rules.
- Develop with `bun tools/minekube-cli/cli.ts dev examples/<game>` against the running dev server, and watch the session in the Effect UI devtools.
- If something is impossible without JVM code, report the runtime gap instead of working around it.
- A network is a folder with `network/velocity.ts` (default export `Network.make(...)` from `@minekube/network`) and its host-free rules beside it in `network/`, typed against `@minekube/velocity` and checked in their own program (`tsconfig.network.json`). `lobby-network` is the reference; run it with `mk server --network` and `mk dev examples/lobby-network`. Minekube's own network features are written the same way, on the same SDK.
