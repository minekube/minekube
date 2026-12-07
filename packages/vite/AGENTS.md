# @minekube/vite

The core `vite` and `mk` share, so a project's `vite.config.ts` and the CLI never disagree: `Config` (the `minekube()` Schema: `bundles`, the `paper`, `minestom` and `velocity` releases with the `plugins` they call, `api`, `dev`, `network`, `instances`, `targets`; planned fields, a target's `hostnames` and `domains`, refused where used), `issuer` (a network's token issuer at the project's API, for a Worker beside the bundles), `core` (one Vite environment per bundle, `minekube_<name>`, so other plugins such as Cloudflare's fit beside it; a virtual entry with the platform's prelude; `buildApp` writing `dist/` and `minekube.json`; `develop` in watch mode installing every build), `Manifest` (`minekube.json`, hash-checked reads), `Install` (atomic installs, the Minekube home, generated platform types into `types/` with `minekube-platform.json`), `Fixed` (the fixed instances), `DevSlot`.

- `src/DevSlot.ts` is the one source of every local port and directory; the CLI's defaults and the e2e tests read it.
- Tests run against a fixture project (`test/fixture`).
