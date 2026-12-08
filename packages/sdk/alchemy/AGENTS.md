# @minekube/alchemy

Minekube as Alchemy resources (`alchemy.run.ts`): a stack declares networks, instances, routes, volumes, grants, bundles and deployments, and each resource is calls of the Minekube API at any URL, so the same stack runs against `mk api` on this machine and against Minekube's. A project is configured by its stack; there is no `vite.config.ts` plugin. The stack and the code share one model, the API's requests: a resource's props are the request type of `@minekube/network` (`Minekube.Instance` takes `EnsureRequest`; the server is `Instance`, never a second `Server`), and the platform and version come from the platform package (`Paper.spec`, `Minestom.spec`), never from a resource of ours. A resource owns exactly what it declared: it leaves what code made and what someone else holds (a route is claimed, updated and deleted only at its revision).

Beside the resources, the modules a project's stage and `mk` share, each its own export (`@minekube/alchemy/<Name>`), free of Alchemy:

- `DevSlot`: the one source of every local port and directory (the dev server, network, API, relay, daemon), moved by `MINEKUBE_DEV_SLOT` or `inSlot`. The CLI's defaults and the e2e tests read it, so never write a local port anywhere else.
- `Vite`: builds a bundle with Vite without reading a `vite.config.ts`: one builder per bundle, an IIFE for GraalJS, a virtual entry with the platform's `preludes` first. `buildBundles` (a build into a directory with its `minekube.json`), `bundle` (one bundle's source in memory, as tests build bots), `watch` and `develop` (every save, the newest build of each bundle handed on).
- `Manifest`: `minekube.json`, the bundles of a build with their SHA-256, read back checked against the files.
- `PlatformRelease`: `Platform`, the version a project is built for (`PlatformRelease`, with plugin APIs) and how people write them. Free of Vite.
- `ReleasedApi`: the API a release of Minekube was made for, stamped into this package's `package.json` as `minekube.api` by `apps/cli/stamp.ts`; `defaultApi` falls back to the local API in a checkout.

Tests: `bun test packages/sdk/alchemy`.
