# Minekube project

Read [the Minekube Games skill](.agents/skills/minekube-games/SKILL.md) before changing the game or the proxy bundle. It covers the rules, the Paper and Velocity APIs from TypeScript, tests and recordings, and the dev servers.

- `src/` is the game (Paper), `proxy/` the proxy bundle (Velocity). A project has either or both.
- `bun run check` and `bun test` before handing off changes.
- `vite.config.ts` names the bundles the project builds and the targets `mk deploy` sends them to. Nothing is built that it does not name.
- `mk dev .` (or `bun run dev`) installs the game on the running dev server and the proxy bundle on the running dev network's proxy, and reinstalls them on every save. `mk build .` writes `dist/`; `mk deploy` uploads it to a network, to the local Minekube API (`mk api`) unless `vite.config.ts` names another, such as Minekube's, `https://api.minekube.com`. Ask before deploying anywhere players are.
- The Minekube SDK packages in `package.json` are the ones this project was created with (from the Minekube distribution, or `vendor/` for a project made from a Minekube checkout). Don't edit them.
- `types/paper` and `types/velocity` get the Paper and Velocity types from the dev servers: their runtimes write them when they start, and `mk dev .` copies them here and reinstalls. Until then `bun run check` cannot find them. Never edit them.
- The Minekube CLI (`minekube`, or `mk`) is installed from the Minekube distribution with `bun add -g <its minekube-cli.tgz URL>`. It keeps the dev servers, Java and its downloads in `~/.minekube` (`MINEKUBE_HOME` moves it). `mk <command> --help` lists the options.
