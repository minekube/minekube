# Minekube project

Read [the Minekube Games skill](.agents/skills/minekube-games/SKILL.md) before changing the game or the network. It covers the rules, the Paper and Velocity APIs from TypeScript, tests and recordings, and the dev servers.

- `src/` is the game (Paper), `network/` the network bundle (Velocity). A project has either or both.
- `bun run check` and `bun test` before handing off changes.
- `mk dev .` (or `bun run dev`) installs the game on the running dev server and the network bundle on the running dev network's proxy, and reinstalls them on every save.
- `vendor/` holds the Minekube SDK packages this project was created with. Don't edit them.
- The Minekube CLI (`minekube`, or `mk`) comes from a Minekube checkout: `bun link --cwd tools/minekube-cli` there. `mk <command> --help` lists the options.
