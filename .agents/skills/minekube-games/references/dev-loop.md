# Dev loop

In the Minekube monorepo the CLI is `bun tools/minekube-cli/cli.ts`; after `bun link --cwd tools/minekube-cli` it is `mk` (or `minekube`).

| Command | Does |
|---|---|
| `mise exec -- mk server [--accept-eula]` | Sets up `.dev/server` once (Paper download with checksum, flat creative world, offline mode, RCON with a random password), builds and installs the runtime plugin, then runs Paper in the foreground on port 25569 with the Effect UI devtools on 4774. `--accept-eula` is needed only for a new server. |
| `mk dev <game>` | Bundles `src/game.ts` with the prelude, installs it as `plugins/MinekubeGames/games/<folder name>.js`, and reinstalls on every save of the game or the SDK. |
| `./gradlew jar generateTypes` in `apps/paper-runtime` | Builds the runtime and regenerates `packages/paper` (types and Schemas). Use the repo's `mise` Java, a GraalVM JDK, which JIT-compiles game code. |

- There is one dev server. Before starting one, check whether port 25569 is already listening. Restart it only for a new runtime jar or a `server.properties` change.
- Deleting `games/<id>.js` uninstalls the game.
- Join with a client of the server's Minecraft version at `localhost:25569`. Operators see the runtime's messages in chat, prefixed `[games]`.
- Server log: the `mk server` terminal, or `.dev/server/logs/latest.log`.

## Runtime messages

| Message | Meaning | What to do |
|---|---|---|
| `Installed <id> (<revision>)`, `Reloaded <id> (<revision>)` | The bundle loaded and started. The revision is the first 8 hex digits of its SHA-256. | Play it. |
| `<id>: bundle rejected, keeping the previous revision. <error>` | Evaluating the bundle failed: a top-level error, a missing global, a bad Java call at module level. The old revision keeps running. | Fix the error. A missing Web global is a runtime gap (see `paper-api.md`). |
| `<id>: start failed. <error>` | The bundle loaded but `start` threw. | Read the error; it is usually the game's own code. |
| `<path> failed in <phase>: <cause>` (red, in chat) | A component failed in `update`, a Command, a Subscription, or `init`. It is in the recording as `Failed` too. | Look it up in the devtools with `get_chain`. |
| `[<id>] <label> took N ms on the server thread` | A handler or task held the tick over 10 ms. The first calls after a reload are slower while the JIT warms up. | Repeat and measure; split or move the work if it stays. |
| `[<id>] <label> skipped: the server thread did not answer within a second` | An event from another thread could not reach the game. | The server is overloaded or blocked. |

## When the types disagree

- An event class missing from `JavaEvents`, a class missing from `JavaClasses`, or a wrong nullability: fix the generator in `apps/paper-runtime/src/typegen` and regenerate. CI fails when the committed types differ from the generator's output.
- After changing the Paper version, regenerate before writing code against it.
