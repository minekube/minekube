# Example games

Write these exactly as a game developer would, following the public [`minekube-games` skill](../tools/minekube-cli/template/.agents/skills/minekube-games/SKILL.md). They prove it. `launcher` is the complete reference.

- Each folder is one game; the folder name is the installed game id. `src/game.ts` default-exports `Paper.make(...)`.
- Split a game in two: `src/<Name>.ts` holds the rules as `Component.define(...).logic(...)` with no `Java.type`, so Stories and replays run in Bun; `src/game.ts` finishes it with `Paper.component(logic)`, turns Paper events into messages with `Paper.event`, and implements the Commands with Paper calls.
- Messages and Command args carry data. Use the generated `Schemas` from `@minekube/paper-types/schemas` for Java values (`java.util.UUID`, enums, registry types) and convert with `fromJava` / `toJava` from `@minekube/paper`.
- Test the rules with `Story` and `Story.explore` in `src/*.test.ts`. Keep real sessions in `recordings/*.ndjson`; the test replays each through today's rules.
- Develop with `bun tools/minekube-cli/cli.ts dev examples/<game>` against the running dev server, and watch the session in the Effect UI devtools.
- If something is impossible without JVM code, report the runtime gap instead of working around it.
- A proxy bundle is a `proxy/` folder with `proxy/velocity.ts` (default export `Velocity.make(...)` from `@minekube/velocity`) and its host-free rules beside it, typed against `@minekube/velocity-types` and checked in their own program (`tsconfig.velocity.json`). `lobby` is the reference; run it with `mk server --network` and `mk dev examples/lobby`. Minekube's own proxy features are written the same way, on the same SDK.
- A backend of your own is a Cloudflare Worker in the same project: `worker/` with `worker/index.ts` (it references `@cloudflare/workers-types`) and its host-free logic beside it, checked in their own program (`tsconfig.worker.json`, with the `vite.config.ts` that loads Cloudflare's plugin, whose types bring the Workers' globals); its tests run in Bun with the main program. `friends` is the reference: `vite dev` runs on Node there, since Cloudflare's plugin cannot start `workerd` from Bun.
