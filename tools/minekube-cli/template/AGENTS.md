# Minekube game

Read [the Minekube Games skill](.agents/skills/minekube-games/SKILL.md) before changing the game. It covers the rules, the Paper API from TypeScript, tests and recordings, and the dev server.

- `bun run check` and `bun test` before handing off changes.
- `mk dev .` (or `bun run dev`) installs the game on the running dev server and reinstalls it on every save.
- `vendor/` holds the Minekube SDK packages this project was created with. Don't edit them.
- The Minekube CLI (`minekube`, or `mk`) comes from a Minekube checkout: `bun link --cwd tools/minekube-cli` there. `mk <command> --help` lists the options.
