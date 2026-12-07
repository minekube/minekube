# Hub

The Minekube hub, `play.<domain>`: a game like any other, on the public SDK (`@minekube/minestom`), deployed by `infra/src/Hub.ts` onto the stock Minestom image with the Minekube runtime. No code of its own on the server side.

- `src/Hub.ts` holds the rules and imports no Java, so `src/Hub.test.ts` runs them in Bun; `src/game.ts` binds them to Minestom: the world, the welcome, `/login`, the server list.
- `src/World.ts` is the world as data: an island in the void with a plaza, a pavilion, paths and trees, generated in code, no map files. `src/World.test.ts` checks the spawn, the view to the welcome and that every block lies in the loaded chunks. Change it and save: the running hub builds the world again (`World.design` differs), players stay on it. The world and the welcome are found again after a swap by their `Tag`.
- The welcome's `[Log in]` asks the Minekube API for a one-time code for `mk login`, with the token in `MINEKUBE_LOGIN_TOKEN` (the hub is the API's login server). Without `MINEKUBE_API` and that token the hub gives no codes.

## Locally, as deployed

One command from this folder, on dev slot 2 (slot 0 is your own dev server):

```sh
MINEKUBE_DEV_SLOT=2 bun run dev
```

It is `mk dev` with `api` and `dev` in `vite.config.ts`: the local Minekube API (http://localhost:4976), the local relay, the Minestom dev server in online mode joined to the network `play` and the API's login server (`dev.loginServer`), its log in `minestom-2/logs/latest.log` in the Minekube home, and the hub built and installed again on every save. Join from your own launcher at `play.localhost:25765`. Click `[Log in]` in the chat, then `mk login --api http://localhost:4976 --code <code>`. Stop it with Ctrl-C; it stops all of it.

A bot can't join in online mode. To test with `mk client`, run the server offline and private instead, from the repository root, which names no `dev.join`: `MINEKUBE_DEV_SLOT=2 mk server --platform minestom --login-server`, `MINEKUBE_DEV_SLOT=2 mk dev apps/hub`, `MINEKUBE_DEV_SLOT=2 mk daemon` and `MINEKUBE_DEV_SLOT=2 mk client --name Bot`.

## Deployed

`bun run staging:deploy --yes` in `infra` bundles it and swaps it live on staging. The first deploy after the switch from Paper replaces the server's image, so check it on staging before prod: a login code end to end through `mk login`, and that the server joins `play` (the trust rule `HubTrust` comes before the Deployment `Hub`, which names its subject).
