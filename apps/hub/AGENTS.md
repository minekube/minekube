# Hub

The Minekube hub, `play.<domain>`: a game like any other, on the public SDK (`@minekube/minestom`), deployed by `infra/src/Hub.ts` onto the stock Minestom image with the Minekube runtime. No code of its own on the server side.

- `src/Hub.ts` holds the rules and imports no Java, so `src/Hub.test.ts` runs them in Bun; `src/game.ts` binds them to Minestom: the world, the welcome, the login key and `/login`, the server list, and the view.
- `src/World.ts` is the world as data: a white plane with a water channel and a black door, generated in code, no map files. `src/World.test.ts` checks the spawn, the view to the door and that every block lies in the loaded chunks. Change it and save: the running hub builds the world again (`World.design` differs), players stay on it. The world is found again after a swap by its `Tag`.
- `src/scene` is the Minecraft vocabulary for Effect UI: displays, interactions, the boss bar, action bar, titles and dialogs as elements of a view (`Minecraft.ts`), a host that turns each render into the few spawns, prop updates and removals it needs (`Host.ts`, tested in Bun with a fake platform) and their Minestom side (`minestom.ts`). Nothing in it knows the hub: once it has proven itself here it moves to the SDK.
- The login key, or `/login`, asks the Minekube API for a one-time code for `mk login`, with the token in `MINEKUBE_LOGIN_TOKEN` (the hub is the API's login server). Without `MINEKUBE_API` and that token the hub gives no codes.

## Locally, as deployed

One command from this folder, on dev slot 2 (slot 0 is your own dev server):

```sh
MINEKUBE_DEV_SLOT=2 bun run dev
```

It is `mk dev` with `api` and `dev` in `vite.config.ts`: the local Minekube API (http://localhost:4976), the local relay, the Minestom dev server in online mode joined to the network `play` and the API's login server (`dev.loginServer`), its log in `minestom-2/logs/latest.log` in the Minekube home, and the hub built and installed again on every save. Join from your own launcher at `play.localhost:25765`. Use the key in the hotbar, then `mk login --api http://localhost:4976 --code <code>`. Stop it with Ctrl-C; it stops all of it.

A bot can't join in online mode. To test with `mk client`, run the server offline and private instead, from the repository root, which names no `dev.join`: `MINEKUBE_DEV_SLOT=2 mk server --platform minestom --login-server`, `MINEKUBE_DEV_SLOT=2 mk dev apps/hub`, `MINEKUBE_DEV_SLOT=2 mk daemon` and `MINEKUBE_DEV_SLOT=2 mk client --name Bot`. `test/hub.e2e.ts` does that end to end: a bot clicks the floating key and must get the login dialog (`bun run test:e2e:minestom`, with `mk server --platform minestom --login-server` running).

## Deployed

`bun run staging:deploy --yes` in `infra` bundles it and swaps it live on staging. The first deploy after the switch from Paper replaces the server's image, so check it on staging before prod: a login code end to end through `mk login`, and that the server joins `play` (the trust rule `HubTrust` comes before the Deployment `Hub`, which names its subject).
