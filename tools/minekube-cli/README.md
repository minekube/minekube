# Minekube CLI

`minekube` (short: `mk`) from the Minekube checkout, using Bun 1.4.4. `minekube --help` and each command's `--help` are the reference for options.

## Develop a game live

```sh
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # the one local Paper server, in .dev/server
bun tools/minekube-cli/cli.ts dev examples/launcher                # build, install, reinstall on save
```

`server` downloads Paper (checksum verified), builds `apps/paper-runtime`, installs it, and runs the server in the foreground on port 25569. `dev` bundles `src/game.ts` with the `@minekube/games` prelude, writes it atomically to `plugins/MinekubeGames/games/<folder name>.js`, and watches the game and the SDK sources. The runtime swaps the game on the next tick.

## Projects and checks

`init <directory>` creates a standalone Bun project with the strict Effect check, a short `AGENTS.md`, the public `minekube-games` skill (`template/.agents/skills`), and an `.mcp.json` for the Effect UI devtools. `check [directory]` runs that project's `check` script (Oxlint with Effect's `strict` preset and TSRS type checking in one invocation).

To use the executables from anywhere, run `bun link --cwd tools/minekube-cli`. Use `minekube` if `mk` already means something else in your shell.
