# @minekube/alchemy

Minekube as Alchemy resources (`alchemy.run.ts`): a stack declares networks, servers, hosts, bundles and games, and each resource is calls of the Minekube API at any URL, so the same stack runs against `mk api` on this machine and against Minekube's. A project is configured by its stack; there is no `vite.config.ts` plugin.

Beside the resources, the modules a project's stage and `mk` share, each its own export (`@minekube/alchemy/<Name>`), free of Alchemy:

- `DevSlot`: the one source of every local port and directory (the dev server, network, API, relay, daemon), moved by `MINEKUBE_DEV_SLOT` or `inSlot`. The CLI's defaults and the e2e tests read it, so never write a local port anywhere else.
- `Vite`: builds a bundle with Vite without reading a `vite.config.ts`: one builder per bundle, an IIFE for GraalJS, a virtual entry with the platform's `preludes` first. `buildBundles` (a build into a directory with its `minekube.json`), `bundle` (one bundle's source in memory, as tests build bots), `watch` and `develop` (every save, the newest build of each bundle handed on).
- `Manifest`: `minekube.json`, the bundles of a build with their SHA-256, read back checked against the files.
- `PlatformRelease`: `Platform`, the version a project is built for (`PlatformRelease`, with plugin APIs) and how people write them. Free of Vite.
- `ReleasedApi`: the API a release of Minekube was made for, stamped into this package's `package.json` as `minekube.api` by `apps/cli/stamp.ts`; `defaultApi` falls back to the local API in a checkout.

Tests: `bun test packages/sdk/alchemy`.
