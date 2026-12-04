# Games demo

- Keep gameplay in TypeScript. Use `Component.logic` for menus and match transitions, and validate events and actions with the generated target schemas. Paper owns world state and physics.
- Compose demos as independent exports in `src/demo-games.ts`. Route events and own resources by installation when adding multi-game support; sharing a server or Worker must not imply shared state or subscriptions.
- Build and activate game-only changes on the existing demo server. Reuse its world and verify the same player connection when testing hot reload. Coordinate an adapter JAR upgrade before interrupting an active server, and disconnect test clients when their checks finish.
- Replay recorded decisions without resending actions. Keep the existing recordings readable when changing the contract or recording format.
- `bun run --cwd apps/games-demo contract` regenerates the demo contract with the shared Minekube CLI generator.
