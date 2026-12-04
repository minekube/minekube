# Minekube CLI

From the Minekube checkout, using Bun 1.4.4:

```sh
bun install --frozen-lockfile
bun tools/minekube-cli/cli.ts init ../my-game
bun install --cwd ../my-game --frozen-lockfile
bun tools/minekube-cli/cli.ts check ../my-game
bun run --cwd ../my-game start
```

To use the executables from anywhere, run `bun link --cwd tools/minekube-cli`
and have Bun's global bin directory on your `PATH`. Then use `mk init <directory>`
or `minekube init <directory>`. Use `minekube` if `mk` already means something
else in your shell, such as the Plan 9 build tool.

`init` takes a new directory and refuses to replace an existing path. The starter
is a standalone Bun project with an Effect example in `src/game.ts` and a pinned
`bun.lock`. `start` runs a local scoring example. `AGENTS.md` points to the
bundled Minekube Games skill; `CLAUDE.md` imports the same instructions.

## Strict check

Use the same commands from the game directory for local development and CI:

```sh
bun install --frozen-lockfile
bun run check
```

`minekube check [directory]` delegates to this package script in the specified
directory (the current directory by default) and returns its exit status.
The script runs Oxlint with Effect's upstream `strict` preset and TSRS
type checking in one invocation. It checks project sources, tests, and
TypeScript configuration files while ignoring dependencies and build output.
On Linux, use a glibc image for the pinned Effect tooling.

## Target schemas

From a game directory, generate Effect schemas from the connected adapter's
OpenAPI URL, an exported JSON file, or an installed adapter JAR:

```sh
minekube contract /path/to/target.openapi.json
```

The output defaults to `src/generated-contract.ts` and is formatted by Bun.
`minekube contract --help` lists output options and the offline `--inspect`
mode. For an authenticated URL, set `MINEKUBE_GAMES_TOKEN`. See the
[Games demo](../../apps/games-demo/README.md#wo-der-vertrag-herkommt) for
exporting a compatible contract. `init` and `check` work locally without a target.
If the CLI later gains remote platform commands, derive those separately from
the platform's OpenAPI contract, as the Akua CLI does for its API commands.

## Local revisions

Publish a synchronous game entry point to a local store and assign a published
revision to a running Paper demo. Use the `MINEKUBE_GAMES_LOCAL_BUNDLE` path
configured on that server.

```sh
revision=$(bun tools/minekube-cli/cli.ts revision publish apps/games-demo/src/survival.local.ts \
  --store /path/to/revisions)
bun tools/minekube-cli/cli.ts revision activate "$revision" \
  --store /path/to/revisions --bundle /path/to/server/survival.local.js
```

Publication bundles the entry and prints its SHA-256 revision ID. Activation
verifies the stored bytes and atomically updates the configured file. Paper
logs the active ID after loading the bundle and switching at the next local
event. To roll back, activate an earlier ID from the same store.
