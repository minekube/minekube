# Games web tools

- An Effect UI app (`effect/ui`), one page per path: `/` the start, `/blocks` a gallery of every block the browser view renders, `/watch?client=<name>` a running client's world, read from the local daemon through Vite's `/daemon` proxy (`vite.config.ts`, the dev slot's daemon). The renderer is `packages/sdk/view`.
- `bun run dev` locally. `infra/alchemy.run.ts` deploys it as the Worker `Web` on `games.minekube.com`, with `/streams/*` relaying the world streams `mk share` publishes (`infra/AGENTS.md`).
- The public site is `apps/platform/website` (minekube.com); keep this app to the Games tools.
