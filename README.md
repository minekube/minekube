# Minekube Games

Build Minecraft games in TypeScript and Effect against the server's real API, and change them while you play. Start with the [runtime decision](docs/runtime.md) and the [Games vision](docs/minekube-games.md).

## In this repo

| Component | Purpose |
|---|---|
| [`apps/paper-runtime`](apps/paper-runtime) | Paper plugin that hosts game bundles in GraalJS and swaps them live. Also writes the types of the server it runs on. |
| [`packages/paper`](packages/paper) | `@minekube/paper`: TypeScript declarations for the Paper API, generated from its jars (`bun run types`), not committed. |
| [`packages/games`](packages/games) | `@minekube/games`: `Game.make`, `Game.on`, and the `Paper` service for Effect games. |
| [`examples`](examples) | Example games. Each folder is one installable game. |
| [`tools/minekube-cli`](tools/minekube-cli) | `minekube` (`mk`): dev server, live install, project scaffold, strict checks. |
| [`apps/web`](apps/web) | Local Effect UI web app. |

[Minekube Website](https://github.com/minekube/website) remains the public entry point and Connect dashboard. Connect, its Java connector, Gate, Bedrock translation, Hub, and Status stay in their own repositories.

## Play with a game locally

Needs Bun 1.4.4 and [mise](https://mise.jdx.dev) for the pinned GraalVM JDK.

```sh
bun install --frozen-lockfile
mise exec -- bun run types                                         # the Paper, Velocity and Minecraft types, generated from their jars
mise exec -- bun tools/minekube-cli/cli.ts server --accept-eula   # Paper on localhost:25569, keep it running
bun tools/minekube-cli/cli.ts dev examples/launcher                # builds and reinstalls on every save
```

Join `localhost:25569` with a Minecraft 26.3 client and right-click the sign next to spawn. Edit [`examples/launcher/src/game.ts`](examples/launcher/src/game.ts) and save: the server swaps the game without a restart. Open `http://127.0.0.1:4774` to watch the game's messages and state in the Effect UI devtools; agents read the same through MCP (`.mcp.json`).

## Checks

```sh
bun run check
bun run test       # game rules and recorded sessions
bun run test:e2e   # runtime guarantees, against the running dev server
bun run build
mise exec -- bun run types   # after a generator or pin change
mise exec -- bun run dist    # the distribution: the CLI, SDK packages and runtime jars, in dist/<build>/
bun run test:release         # the CLI from that distribution, outside the repo (stop mk server first)
```

The [Java protocol codegen prototype](tools/java-protocol-codegen) is a standalone research tool. It generates Rust packet IDs and selected codecs from an official Minecraft server JAR.

## License

MIT, see [LICENSE](LICENSE). The Paper, Velocity and Minecraft types are not part of this repository: they are generated from those projects' jars on each machine.
