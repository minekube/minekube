# Example games

- Each folder is one game: `src/game.ts` default-exports `Game.make(...)`. The folder name is the installed game id.
- Write game logic against the generated Paper types (`Java.type("…")`, `Game.on("…Event", …)`). If something is impossible without JVM code, report the runtime gap instead of working around it.
- Develop with `bun tools/minekube-cli/cli.ts dev examples/<game>` against the running dev server. Check the result in game.
