# Hub

The Minekube hub, `play.<domain>`: a game like any other, on the public SDK (`@minekube/minestom`), deployed with `mk deploy` as anyone deploys theirs, onto a server `infra/src/Hub.ts` runs from the stock Minestom image with the Minekube runtime. No code of its own on the server side.

- `src/Hub.ts` holds the rules and imports no Java, so `src/Hub.test.ts` runs them in Bun; `src/game.ts` binds them to Minestom: the world, the welcome, the login key, `/login` and `/help`, the server list, and the view.
- The view keeps behaviour and look apart, as `effect/ui/kit` does. `src/kit` holds headless pieces: the split-flap `Board`, `Dialog`, `TabList` and the login `Key`. Each takes the consumer's state and the messages its handlers report, and hands its `view` parts to draw with the consumer's own elements. `src/styles` draws them in Minekube's look (`brand.ts`: the website's ink, muted grey and orange, the logo beside the wordmark). `src/departures.ts` is what the board says.
- `src/Website.ts` reads the website from this monorepo: the blog's newest posts (Vite reads `apps/platform/website/src/content/docs/blog` into the bundle at build time) and the docs pages the hub links to. The logo is `apps/platform/website/public/minekube-logo.png`, inlined. `src/Website.test.ts` checks the pages exist.
- The world is the hall (`src/Hall.ts`, HALL.md), a view of the world renderer (`src/world`, README there) with the departure board, the logo's name and the clock's hands as displays in the same view. `src/World.ts` is its site: the chunks the game loads, all of them before the hall is shown (displays stand only in loaded chunks), and the volume the view clears to air first, so what an earlier design left goes. `src/World.test.ts` checks the spawn, the view down the nave and that every block lies in the loaded chunks. Change it and save: the running hub patches the world in place, players on it. The world is found again after a swap by its `Tag`.
- Minestom sends entities within its entity view distance, 5 chunks unless `-Dminestom.entity-view-distance` says more; the board is 6 chunks from the arrival. The server gets 8 through `JAVA_TOOL_OPTIONS`: in `infra/src/Hub.ts`, and locally in `bun run dev`. Set it the same way for `mk server`.
- `src/scene` is the Minecraft vocabulary for Effect UI: displays, interactions, the boss bar, action bar, titles and dialogs as elements of a view (`Minecraft.ts`), a host that turns each render into the few spawns, prop updates and removals it needs (`Host.ts`, tested in Bun with a fake platform) and their Minestom side (`minestom.ts`). Nothing in it knows the hub: once it has proven itself here it moves to the SDK.
- The login key, or `/login`, asks the Minekube API for a one-time code for `mk login`, with the token in `MINEKUBE_LOGIN_TOKEN` (the hub is the API's login server). Without `MINEKUBE_API` and that token the hub gives no codes.
- Then the hub shows the player where they play: with the same token it asks `GET /v1/logins/:player` whether they logged in to mk and which networks they own, each deployed or not, nothing else (`docs/network.md`, "Konten"). It asks when a player joins, on `/networks` or the compass in the hotbar, and while a player holds a code they have not used: 2 s after it came, then every 5 s, until they used it, it ran out or they left. Once they did, their networks open in place of the code, with a line in the chat (`/join <network>` behind each name). It asks for a player once at a time, shows an answer younger than 5 s again without asking, and runs at most four lookups at once. A deploy swaps the revision in with players on it: what the hub needs of an earlier revision is kept on each player as a Minestom `Tag` (greeted, the login code it gave them), so the new one asks for everyone's networks again, polls for who held a code, and greets once who was not greeted. A network joined before the hub has an answer for the player starts a lookup and says to try again. Joining is Minecraft's transfer to `<network>.<domain>`, the domain the API names (`GET /v1/sessions/hub`, as `mk deploy` says where players join), asked as the hub starts so the API client's first request, slow while its code runs cold, is not made inside the first player's join (`LookUpDomain`), on the port the player reached the hub by: the relay's, 25565 on Minekube, with the address in the chat for a client that does not go. The relay passes the transfer's handshake on as it is, so the target must take transfers: every server mk starts does (`-Dminestom.accept-transfers=true`, `accepts-transfers=true`), the hub too (`infra/src/Hub.ts`).

## Locally, as deployed

One command from this folder, on dev slot 2 (slot 0 is your own dev server):

```sh
MINEKUBE_DEV_SLOT=2 bun run dev
```

It is `mk dev` with `api` and `dev` in `vite.config.ts`: the local Minekube API (http://localhost:4976), the local relay, the Minestom dev server in online mode joined to the network `play` and the API's login server (`dev.loginServer`), its log in `minestom-2/logs/latest.log` in the Minekube home, and the hub built and installed again on every save. Join from your own launcher at `play.localhost:25765`. Use the key in the hotbar, then `mk login --api http://localhost:4976 --code <code>`. Stop it with Ctrl-C; it stops all of it.

A bot can't join in online mode. To test with `mk client`, run the server offline and private instead, from the repository root, which names no `dev.join`: `MINEKUBE_DEV_SLOT=2 JAVA_TOOL_OPTIONS=-Dminestom.entity-view-distance=8 mk server --platform minestom --login-server`, `MINEKUBE_DEV_SLOT=2 mk dev apps/networks/hub`, `MINEKUBE_DEV_SLOT=2 mk daemon` and `MINEKUBE_DEV_SLOT=2 mk client --name Bot`. `test/hub.e2e.ts` does that end to end: a bot clicks the floating key and must get the login dialog; another logs in to mk with the hub's code, must see its networks (none, then one with nothing deployed, then one to join) and is transferred to `<network>.localhost` by its button, into the Minestom server, then into the Paper dev server of the next slot (`MINEKUBE_DEV_SLOT=<slot + 1> mk server --platform paper`), each of which must take it in (`bun run test:e2e:minestom`, with `mk server --platform minestom --login-server` running). It copies the bot's pictures of the networks to `.dev/hub/`.

## Deployed

Infra runs the server; the game goes up as anyone's, with `mk deploy`.

1. **The server:** `bun run staging:deploy --yes` in `infra`. It makes the server from the stock image of the Minestom release `vite.config.ts` names, with no game in it, its service account, and the trust rule `HubTrust` that lets that account into `play` (before the Deployment `Hub`, which names its subject). It changes only with the image, the server's config or the rule, never with the game.
2. **The game:** from this folder, as an admin of the stage's API (`infra/AGENTS.md`), with the cluster's kubeconfig; in a fresh checkout `mise exec -- bun run types` first, as the hub imports the generated Minestom types:

   ```sh
   MINEKUBE_API_TOKEN=$(kubectl --kubeconfig ~/.kube/minekube-prod create token mk-admin -n minekube-staging --audience https://api.staging.minekube.com) \
     bun run deploy --api https://api.staging.minekube.com
   ```

   `bun run deploy` is `mk deploy`: it builds the hub by `vite.config.ts`, uploads it as a version of `play` and assigns it to the target `hub`, every server of the network. The server's connector fetches it and the runtime swaps it in, players connected. `mk versions list` and `mk rollback`, with the same `--api`, show what ran and go back. Prod is the same with `minekube-prod` and `https://api.minekube.com`.

A server that joins `play` before any Minestom version of it runs no game: after the switch from the Paper hub, deploy the game right after the server. Check it on staging before prod: a login code end to end through `mk login`, and that the server joins `play`.
