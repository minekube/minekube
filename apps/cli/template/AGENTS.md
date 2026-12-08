# Minekube project

Read [the Minekube Games skill](.agents/skills/minekube-games/SKILL.md) before changing the game or the proxy bundle. It covers the rules, the Paper and Velocity APIs from TypeScript, tests and recordings, and the dev servers.

- `src/` is the game (Paper), `proxy/` the proxy bundle (Velocity). A project has either or both; `mk add proxy` or `mk add game` adds the one it lacks. A game can run on Minestom instead, a Minestom bundle in the stack ([Minestom](.agents/skills/minekube-games/references/minestom.md)).
- `bun run check` and `bun test` before handing off changes.
- Write it the Effect way; the platform only adds what Effect has no concept for (Paper events, commands, permissions):
  - time: `Schedule` and `Stream.fromSchedule` in a Subscription that the Model asks for only while it matters, not a timer that always runs; `TestClock` where a test needs time;
  - things to clean up (entities, boss bars, tasks): `Effect.acquireRelease` in the revision's `Scope`;
  - data: `Schema`; settings: `Config`; services: `Layer`; expected failures: typed errors, not `try`/`catch`.
- Server commands from any terminal: `mk server exec <command>`. A second dev setup on this machine runs in its own dev slot (`--slot N`, or `MINEKUBE_DEV_SLOT`): every port moves by 100 per slot, see the skill's dev loop.
- `alchemy.run.ts` is the project's Alchemy stack: its network, servers, routes, bundles and the deployments that put bundles on servers. Nothing is built or deployed that it does not declare. `mk plan` shows what a deploy would change.
- `mk dev` (or `bun run dev`) starts the dev server unless one runs, installs the game there and the proxy bundle on the running dev network's proxy, and reinstalls them on every save. `mk dev` is `alchemy dev`. `mk deploy [stage]` builds the bundles and deploys the stack, at Minekube's API unless `--api` or `MINEKUBE_API` names another (`--api local` for the one on this machine); pass `--yes`, since an agent cannot answer its question. Ask before deploying anywhere players are.
- `mk` knows it runs for a coding agent: it prints full detail without color and never asks, failing with the flag to pass instead (`mk dev --init <folder>`, `mk login --code <code>`, `--accept-eula` only once the user agrees). List commands take `--json`.
- The Minekube SDK packages in `package.json` are the ones this project was created with (from the Minekube distribution, or `vendor/` for a project made from a Minekube checkout). Don't edit them.
- `types/<platform>` (`types/paper`, `types/velocity`, `types/minestom`) holds the types of the platform versions the stack names, generated from their jars without a server: `mk init` generated them, and `mk types` (which `mk dev` runs first) generates them again after a version change. Never edit them.
- The Minekube CLI (`minekube`, or `mk`) is installed with `curl -fsSL https://minekube.com/install | bash` (Windows: `powershell -c "irm https://minekube.com/install.ps1 | iex"`); run it again to upgrade. It keeps the dev servers, Java and its downloads in `~/.minekube` (`MINEKUBE_HOME` moves it). `mk <command> --help` lists the options.
