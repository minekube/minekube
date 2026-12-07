# Minekube CLI

- Keep `minekube` the full command name and `mk` an optional shorthand. Put current options and usage in command help.
- Keep target contract generation separate from future Minekube platform API commands. Use the target OpenAPI as the schema source, preserve native names, and format generated TypeScript before writing. Leave an identical output file untouched.
- Everything the CLI needs from the checkout goes through `installation.ts` (and `api-bundle.ts` for the local API, `relay.ts` for the relay), which has a release answer for it: a download from the distribution or its vendor, verified by the manifest. Never reach for `../../` from a command.
- `init` creates an independent Bun project without replacing an existing path. New projects get the strict check, a short `AGENTS.md`, and the Games skill. Keep shared guidance in one place and point to CLI help for command details.
