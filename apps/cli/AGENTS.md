# Minekube CLI

`mk` (`minekube` in full). What each command does is in [README.md](README.md) and in `mk <command> --help`; `bun apps/cli/reference.ts` writes the website's CLI reference from the commands, so run it after changing one (CI fails on drift).

- Keep `minekube` the full command name and `mk` an optional shorthand. Put current options and usage in command help.
- A command calls an HTTP API and nothing else: the Minekube API through `MinekubeApi` (`packages/platform/network`), the daemon's (`api.ts`), the relay. What `mk` would compute, the API computes (root `AGENTS.md`, "One capability, three surfaces"). `deploy.test.ts` is the pattern: commands against a Minekube API of their own.
- Everything the CLI needs from the checkout goes through `installation.ts` (and `api-bundle.ts` for the local API, `relay.ts` for the relay), which has a release answer for it: a download from the distribution, verified by the manifest. Never reach for `../../` from a command.
- Where the CLI shares code with the stacks it imports `@minekube/alchemy`: `DevSlot` (every local port and directory; the e2e tests read it too), `Manifest` (`minekube.json`), `PlatformRelease` (platforms, releases, plugin APIs), `Vite` (building a bundle) and `ReleasedApi` (the API a release was made for, stamped into the tarball by `stamp.ts`). What only `mk` does with files lives here: `install-files.ts` (atomic installs into the dev servers' folders, generated types into a project's `types/`) and `dev-report.ts` (what `mk dev` reports).
- The root `package.json` lists this folder's test files one by one: add a new `*.test.ts` there.

## `mk init` and the template

`template/` is a standalone project, outside the root type check and tests. Its `AGENTS.md` and the public skill (`template/.agents/skills/minekube-games`) speak to a game developer in their own project.

- `mk init <directory> [--game] [--proxy]` refuses a path that exists, stages the project beside it and moves it there whole. It copies the template's files of those parts (`templateFiles` in `commands.ts`: `src/` for a game, `proxy/` for a proxy bundle, a game when neither flag is given; `gitignore` becomes `.gitignore`, since packing drops that name) and the public skill, keeps the parts' dependencies and runs `bun install`. Every SDK package (`sdkPackages` in `installation.ts`) comes packed from the checkout into the project's `vendor/`, named by its hash, or from a release as its distribution URL.
- It writes `vite.config.ts`: bundles named after the directory, the newest stable Paper version a host runs and the newest Velocity (or `--paper`, `--velocity`), the game's fixed instance, a commented target.
- The platform types are no package: `types/paper` and `types/velocity` hold only a `package.json`. `mk types` (`types.ts`, and `mk dev` first) resolves the build at PaperMC's Fill API (`platforms.ts`; Minestom from Maven Central, `minestom.ts`), lets Paperclip fetch Mojang's server and libraries, runs the generator into `<home>/types/<platform>/<version>-<build>` and copies that in (`syncTypes` in `install-files.ts`). So `mk init` needs Java and PaperMC, or a cached build.
- After a dependency change, copy the `bun.lock` a fresh `mk init` writes back into `template/`. Verify the template as a user gets it: `.agents/skills/minekube-monorepo/references/verify.md`, step 5.
