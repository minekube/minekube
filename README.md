# Minekube

TypeScript-first monorepo for Minekube. Bun manages the workspace, Effect powers application code, Effect UI renders the web app, and Alchemy declares infrastructure.

| Workspace | Purpose |
|---|---|
| [`apps/web`](apps/web) | Effect UI app built with Vite |
| [`infra`](infra) | Alchemy v2 stack for Cloudflare Workers Static Assets |

```sh
bun install --frozen-lockfile
bun run dev
bun run check
bun run build
```

`bun run dev` starts the web app at `http://localhost:5173` without cloud credentials.

## Infrastructure

`infra/alchemy.run.ts` is the Cloudflare deployment definition. Once a Cloudflare profile is configured, preview changes with `bun run plan --stage dev`. Use `bun run deploy --stage dev` to apply them. CI checks the TypeScript and builds the site without deploying.

Effect UI ships in Effect 4.2 under `effect/ui`. The Bun catalog keeps the workspace's Effect and Alchemy versions aligned.
