# Verifying a change

## Checks and tests

| Command | Does |
|---|---|
| `bun run check` | Type check and lint in one run, as a project's `check` does: `effect-tsgo` runs Oxlint's type-aware rules on tsrs with the Effect strict preset (`.oxlintrc.json`), each file in its program: the server's (`tsconfig.json`), client bundles' (`tsconfig.client.json`), proxy bundles' (`tsconfig.velocity.json`), Minestom games' (`tsconfig.minestom.json`) and Workers' (`tsconfig.worker.json`). Warnings fail it too. Needs the platform types and Astro's content types (`bun run --cwd apps/website sync`). |
| `bun run test` | `cargo test` of the Rust workspace, then in Bun: the guidance check, Stories and recording replays of `examples` and `packages`, the API's, hub's, website's and `infra`'s tests, and the CLI's (the daemon against a fake client, deploys and instances against a Minekube API of their own). |
| `cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings` | The Rust side, as CI runs it. |
| `bun run test:e2e` | Against the running dev server and dev network: the runtime contract tests (RCON, status ping), the player-view tests, which start a real client (they need `mk dev examples/launcher`, `mk dev examples/browser-wall` with the Kitesurf container named in `examples/browser-wall/src/game.ts`, and `mk server --network`; `outage.e2e.ts` runs a Kitesurf container of its own on 8788 and kills it), and the browser view's. Local only. |
| `bun run test:e2e:minestom` | Against `mk server --platform minestom`: the runtime contract, and Mojang's client of Minestom's Minecraft version joining the probe. |
| `bun run test:e2e:host` | The process host's journey (`tools/minekube-cli/host.e2e.ts`). |
| `bun run test:matrix` | The client version matrix (`examples/lobby/matrix.e2e.ts`): the official client of every protocol Velocity serves from 1.20.6 on joins the dev network, lands in the lobby, gets `/lobby`'s answer and survives a kick, driven by a proxy bundle (`examples/lobby/test/driver`) since a vanilla client runs none. `MINEKUBE_CLIENT_VERSIONS=1.21.4,26.3` picks versions. Nightly in CI (`matrix.yml`, on a virtual display); locally each client opens a window, since only the client runtime can hide one. 1.21.2 is expected to fail (`broken`, ViaBackwards#1392) and turns the test red once it plays. |
| `bun run test:release` | The CLI as a user outside the repo gets it (`tools/minekube-cli/release.e2e.ts`): builds the distribution, serves it as `MINEKUBE_DIST`, installs the CLI with `bun add -g` into a temporary `HOME`, then `mk init`, `mk server --accept-eula`, `mk dev .` until `Installed`, and the project's checks and tests. Uses the dev server's ports, so stop `mk server` first; downloads about 1 GB. Local only. |

CI (`.github/workflows/ci.yml`) also runs `mk init` for a game and for both parts with their checks and tests, and fails on drift of generated files that are committed: `packages/connect-wire/registry.schema.json` (`bun packages/network/scripts/registry-schema.ts`), the website's CLI reference (`bun tools/minekube-cli/reference.ts`), and the Paper and Fabric runtimes' `interfaces.txt` (`generateTypes`; Velocity's and Minestom's are committed too but not compared yet). Run the generator after changing what it reads.

CI runs only what a change needs. `.github/changes.sh` sorts what changed (on `main` since the newest commit whose build passed, in a pull request what it changes) into what `check`, the runtimes' Gradle tests, the Windows job and a release need; the website job, which also checks the docs and agent guidance, runs for every change. A path no rule names counts as code that ships, so a new folder that ships nothing (like `infra/`) goes into the script's `unshipped` rule. The natives are cached by the hash of everything they are built from (`natives.yml`), and a server image is built again only when what goes into it changed.

## A platform change end to end

1. `bun run check`, `bun run test`.
2. Runtime or SDK changed: rebuild, restart the dev server (say so first), `bun run test:e2e`. A guarantee the runtime gives is a case in its `test/runtime.e2e.ts`, with the probe as the only game or bundle.
3. Behavior a player sees: `mk dev examples/<game>`, then a player-view test (`examples/launcher/launcher.e2e.ts` is the pattern: a client bundle plays, the test drives the client through the daemon API and reads both recordings, the server's and the client's), or `mk daemon` and `mk client` with a bundle by hand. Read both sessions in the devtools or over MCP (`.mcp.json`).
4. Generator changed: copy `packages/paper-types`, `packages/minestom-types`, `packages/velocity-types` and `packages/minecraft-types` aside before `bun run types` and diff them after; only what you meant changes. Then restart the dev server and compare its `plugins/Minekube/types` with `packages/paper-types`.
5. CLI, template or distribution changed: `bun run test:release`, and `mk init` (with `--proxy`, and `--game --proxy`, when the proxy half changed) into the scratchpad, then `bun run check`, `bun test`, `bun --bun vite build` and `mk dev .` there.
