# Minekube Games

- Read [the Games vision](docs/minekube-games.md) for product direction and the [repo map](README.md#in-this-repo) for ownership. Connect, Gate, Bedrock translation, Hub, Status, and the public website remain external integrations.
- Use Bun, TypeScript, Effect services and Layers, and the official `effect/ui`. Use Alchemy for declarative infrastructure.
- Build against the actual game-server backend. Paper and Minestom have their own APIs, names, and schemas. Generate Effect contracts from the target OpenAPI and regenerate output through the CLI.
- A game is an explicit TypeScript export. Source packages, installed games, deployment artifacts, and Worker processes are separate boundaries.
- Verify changes with `bun run check`, `bun test apps/games-demo/src tools/minekube-cli`, and `bun run build` as applicable. Component instructions describe backend and runtime checks.
