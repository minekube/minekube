# Games infrastructure

- Define environments and bindings with Alchemy. Game rules stay in the games; nothing here may be needed for local development.
- Keep production deployment separate from local verification.
- `alchemy.run.ts` deploys the stage `prod`: the Worker `Web` on `games.minekube.com` (`src/Web.ts`, the web app as assets plus `/streams/*`) and the Durable Object `Stream` (`src/Stream.ts`, one world stream relay each). `bun run plan`, then `bun run deploy`; the publish key comes from `infra/.env`. Details and costs in `docs/live-view.md` under Deployment.
- `network.run.ts` deploys the registry from `apps/registry` (`bun run network:plan`, `bun run network:deploy`); not deployed yet, its domain is open. Its code and local runs live in `apps/registry`.
