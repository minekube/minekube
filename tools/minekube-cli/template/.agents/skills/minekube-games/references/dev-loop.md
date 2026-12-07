# Dev loop

| Command | Does |
|---|---|
| `mk types` | Generates `types/paper` and `types/velocity` for the versions `vite.config.ts` names (`paper.version`, `velocity.version`), from those builds' jars, without a server. Cached in `~/.minekube` per build. |
| `mk server [--accept-eula]` | Runs the local Paper dev server, on the Paper version the project names when started in its folder, on port 25569 (flat creative world, offline mode) with the Minekube runtime and the Effect UI devtools on port 4774. `--accept-eula` accepts the Minecraft EULA when the server is created; ask the user before passing it. |
| `mk dev .` (or `bun run dev`) | Runs `mk types`, then builds every bundle `vite.config.ts` names, installs each where its platform runs (a `paper` bundle on the dev server as `<name>.js`), and builds and installs again on every save of a file a bundle imports. Talks to a Minekube API only to ensure the fixed `instances` of `vite.config.ts`, and only warns when it cannot. |
| `mk build .` (or `bun run build`, or `vite build`) | Builds the bundles into `dist/` with `dist/minekube.json`, which names each with its platform, platform version and SHA-256. `mk deploy` uploads that ([deploying](deploy.md)). |
| `mk check` | Runs the project's `check` script. |

`mk` is also called `minekube`; `mk <command> --help` lists the options.

- Use one dev server. Before starting one, check whether port 25569 is already listening.
- Stopping `mk dev` leaves the game installed. Reinstalling replaces it.
- A bundle is installed under its name in `vite.config.ts` (`mk init` takes it from the project folder). That name is the `<id>` in the runtime messages below.
- A mistake in `vite.config.ts` stops `mk dev` and `mk build` with one line per wrong field, such as `targets.prod.selector: Missing key`.
- Join with a Minecraft client of the server's version at `localhost:25569`. Operators see the runtime's messages in chat, prefixed `[games]`.
- The server log is the `mk server` terminal, or `logs/latest.log` in the server directory.
- The dev server lives in `~/.minekube/server` (`MINEKUBE_HOME` moves the whole folder). Its first start downloads Java (GraalVM), Paper, Minecraft's server and the Minekube runtime matching the CLI, about 500 MB.
- The Paper and Velocity types are not a package: `mk types` (and `mk dev .` first) generates them for the versions `vite.config.ts` names into `types/paper` and `types/velocity` and runs `bun install`; never edit them. `vite dev` alone does not generate them and only warns when they are another version. To move to another version, change `paper.version` (or `velocity.version`), run `mk types` and `bun run check`, and restart `mk server` in the project folder; `mk dev` warns while the dev server runs another version.

## Runtime messages

| Message | Meaning | What to do |
|---|---|---|
| `Installed <id> (<revision>)`, `Reloaded <id> (<revision>)` | The bundle loaded and started. The revision is the first 8 hex digits of the bundle's SHA-256. | Play it. |
| `<id>: bundle rejected, keeping the previous revision. <error>` | Evaluating the bundle failed: a top-level error, a missing global, a bad Java call at module level. The old revision keeps running. | Fix the error. A missing Web global is a missing capability (see `paper-api.md`). |
| `<id>: evaluating revision <revision> took longer than 60 s, stopped` | The bundle's top-level code did not return within a minute, often a loop that never ends. Its revision is rejected (the line after it), and a later one loads as usual. | Find the loop or wait at module level; top-level code only defines the game. |
| `<id>: start failed. <error>` | The bundle loaded but starting the game threw. | Read the error; it is usually the game's own code. |
| `<path> failed in <phase>: <cause>` (red, in chat) | A component failed in `update`, a Command, a Subscription, or `init`. It is in the recording as `Failed` too. | Look it up in the devtools with `get_chain`. |
| `<id>: the game failed and started over from init (restart <n>)` | The line above it says what failed. The game runs again with a fresh Model. | Fix the bug; the recording shows the entries before the failure. |
| `<id>: the game failed more than 3 times in a minute and stays off until its next revision` | The game fails right away, often in `init`. | Fix it and save; the next revision starts it. |
| `[<id>] <label> took N ms on the main thread (...)` | A handler or task held the server tick over 10 ms. The parentheses say what explains it: `first call in this revision, cold`; `usually M ms`, the label's median, so a call far above it is a one-off (a code path running for the first time, a hiccup); the garbage collection pauses inside it; and `revision N s old` while a new revision's code still runs cold. | A first call or a one-off early in a revision: repeat it. A call near its usual time is slow work: split it or move it out of the tick. |
| `[<id>] <label> skipped: <label> from <thread> waited over a second for the bundle thread` | An event from another thread could not reach the game. | The server is overloaded or blocked. |

## When the types are wrong

A missing event or class, or wrong nullability, is a bug in the generated types. Report it with the class name and the Paper version `vite.config.ts` names instead of casting around it.
