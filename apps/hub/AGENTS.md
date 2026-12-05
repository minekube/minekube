# Hub

The Minekube hub, `play.<domain>`: a game like any other, on the public SDK (`@minekube/games`), deployed by `infra/src/Hub.ts` onto a stock Paper server with the Minekube runtime. No code of its own on the server side.

- `src/Hub.ts` holds the rules and imports no Java, so `src/Hub.test.ts` runs them in Bun; `src/game.ts` binds them to Paper.
- Locally: `mk server`, then `bun run dev` here. On staging: `bun run staging:deploy --yes` in `infra` bundles it and swaps it live.
