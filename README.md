# Minekube

TypeScript-first monorepo for Minekube. Bun manages the workspace, Effect powers application code, Effect UI renders the web app, and Alchemy declares infrastructure.

## Stack map

| App | Target |
|---|---|
| [`web`](apps/web) | Website and dashboard on Cloudflare. The Effect UI starter is already in this repo. |
| [`connect`](apps/connect) | Connect API, endpoint registration, connector watches, and session proposals on Workers and Durable Objects. |
| [`edge`](apps/edge) | Private Minecraft ingress and gameplay routing. Fly first; compare the same Java build on Bunny. |
| [`bedrock`](apps/bedrock) | Bedrock translation and gameplay transport, with GeyserLite as the baseline and Geyserite as the Rust candidate. |
| [`hub`](apps/hub) | In-game server browser and fallback lobby. |
| [`status`](apps/status) | Public status site and health signal aggregation on Cloudflare. |
| [`connector-java`](apps/connector-java) | Integration point for the independently maintained public Java connector. |

These are component boundaries, not a requirement to run seven independent deployments. In particular, keep the Connect API and watch in one Worker while they share an owner and release cycle. Start with one connector, one edge, and one real join. Use that slice to measure whether we can remove the dedicated Watch VM and its join-path NATS dependency.

## Repository boundaries

- **Private product monorepo:** website, dashboard, Connect control plane, hosted routing and policy, hub, status, integration tests, and [`infra`](infra). Move code from existing private repos when there is a migration to make, with one canonical source per component.
- **Independent projects:** keep [Gate](https://github.com/minekube/gate), [GeyserLite](https://github.com/minekube/geyserlite), [Connect Java](https://github.com/minekube/connect-java), and [Craftless](https://github.com/minekube/craftless) in their own public repos for users, releases, issues, and contributions. [Geyserite](https://github.com/minekube/geyserite) stays in its own private repo for now and is a candidate for a standalone release after reviewing licensing and what would be exposed in its history. A future general-purpose Rust Gate can follow the same model; the hosted Minekube adapter stays private.
- **Integration:** pin a released library or artifact when the stack only consumes one. Use a [Git submodule](https://git-scm.com/book/en/v2/Git-Tools-Submodules) under `vendor/` when integration work actually needs that project's source in the checkout. The upstream repo owns its code and releases; the parent pins a commit and tests it with the stack. Private submodules need their own checkout access in CI. An app README stays under `apps/` either way.

| Source checkout | Use |
|---|---|
| [`vendor/gate`](vendor/gate) | Java edge baseline and protocol reference |
| [`vendor/geyserite`](vendor/geyserite) | Rust Bedrock translation and NetherNet work; requires access to the private repo |
| [`vendor/connect-java`](vendor/connect-java) | Connector compatibility and cross-repo integration work |

The Bun workspace works without these checkouts. Initialize only the source you need:

```sh
git submodule update --init --depth 1 vendor/gate vendor/connect-java
git submodule update --init --depth 1 vendor/geyserite
```

For a Geyserite build that needs its upstream sources, run `git -C vendor/geyserite submodule update --init --recursive`. Make project changes on a branch in the corresponding repo, merge them there, then update the pinned commit in Minekube.

## Local development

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
