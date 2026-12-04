# Minekube Games

The workspace for building and running Minecraft games with TypeScript and Effect. Start with the [Games vision](docs/minekube-games.md) or play the [Paper demo](apps/games-demo).

## In this repo

| Component | Purpose |
|---|---|
| [`apps/games-demo`](apps/games-demo) | Paper driver, Effect game logic, recordings, and offline replay. |
| [`apps/opencode-chat`](apps/opencode-chat) | Private OpenCode chat mode for a local Paper server. |
| [`tools/minekube-cli`](tools/minekube-cli) | `minekube` (`mk`) project scaffold, target contract generation, strict checks, and local revision management. |
| [`apps/web`](apps/web#match-replay) | Local Effect UI viewer for match recordings. |
| [`infra/games.demo.run.ts`](infra/games.demo.run.ts) | Alchemy stack for the demo Worker. |

[Minekube Website](https://github.com/minekube/website) remains the public entry point and Connect dashboard. Connect, its Java connector, Gate, Bedrock translation, Hub, and Status stay in their own repositories. Games can integrate with those services through their APIs and released artifacts.

## Local development

```sh
bun install --frozen-lockfile
bun run dev
bun run check
bun run build
```

`bun run dev` starts the replay viewer at `http://localhost:5173` without cloud credentials. Follow the [Paper demo setup](apps/games-demo/README.md) to play a Survival match and capture a recording.

The [Java protocol codegen prototype](tools/java-protocol-codegen) is a standalone research tool. It generates Rust packet IDs and selected codecs from an official Minecraft server JAR.
