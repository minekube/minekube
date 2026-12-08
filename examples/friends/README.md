# Friends

A friends list for a Minecraft network, as your own backend on Cloudflare: a Worker with a Durable Object holds who is friends with whom and who is online where, and a lobby bundle on each Paper server calls it with Effect RPC over a WebSocket. Players type `/friend add <name>` and `/friend list`, and see their friends online when they join.

The Worker knows which server calls it from the server's [instance token](https://minekube.com/identity/instance-tokens): the bundle asks for one with `Instance.token`, the Worker verifies it against the network's public keys. There is no secret in the bundle and nothing to register; a server that joins the network can call the Worker, a server that leaves or that you remove (`mk instances remove`) can't, within a minute for new connections and when its token runs out for open ones (see below).

| Path | Is |
| --- | --- |
| `src/FriendsApi.ts` | The calls between lobby and Worker, an Effect `RpcGroup` both sides import |
| `src/Lobby.ts` | The lobby's rules, with Stories in `src/Lobby.test.ts` |
| `src/game.ts` | The lobby bundle: Paper events and `/friend` become messages, Commands call the Worker |
| `src/Backend.ts` | The RPC client: one WebSocket to the Worker, a new instance token on each connect |
| `worker/index.ts` | The Worker: checks the token, hands the connection to the Durable Object |
| `worker/Caller.ts` | Verifies an instance token with [jose](https://github.com/panva/jose) |
| `worker/Friends.ts` | The backend in the Durable Object: friendships in its storage, who is online in memory |
| `vite.config.ts` | `cloudflare()` and `minekube()` side by side: the Worker, its Durable Object and its variables in `cloudflare({ config })`, the bundle in `minekube()`. There is no wrangler file. |

## Run it on your machine

You need the Minekube CLI (`mk`) and Java, as for any Minekube project. Three terminals, from this folder:

```sh
mk api          # the Minekube API on your machine, http://localhost:4776
mk server            # the dev server; dev.join in vite.config.ts puts it into the network "friends"
bun run dev          # vite dev: the Worker on http://localhost:8787 in workerd, the bundle onto the dev server
```

`bun run dev` runs `vite dev` with Node: Cloudflare's plugin cannot start `workerd` from Bun. `mk dev .` builds and installs the bundle too, but without the Worker.

Join the dev server with two accounts (it is in online mode while it is in a network), and `/friend add` one from the other. `bun test` runs the rules, the backend and the token checks without any server.

In development the bundle connects to `http://localhost:8787` and the Worker trusts the issuer of the network `friends` at the local Minekube API, `http://localhost:4776/n/friends`.

## Deploy it to your own Cloudflare account

The Worker runs on your account; Minekube has no part in it. The Worker fetches your network's public keys from the Minekube API, so the network has to be on an API the Worker can reach, such as Minekube's or one you host.

1. **Point the project at your Minekube API.** Add `api` to `project` in `vite.config.ts` (or set `MINEKUBE_API`): Minekube's, `https://api.minekube.com`, or your own. Add a target for the lobby bundle too:

   ```ts
   const project = {
     bundles: { friends: { platform: "paper", entry: "src/game.ts" } },
     api: "https://api.example.com",
     targets: { prod: { network: "my-network", selector: "stage=lobby" } },
     dev: { join: "friends" },
   } satisfies Options;
   ```

2. **Say where the Worker will be.** Create `.env.production` (it stays out of git):

   ```sh
   FRIENDS_BACKEND=https://friends.<your-subdomain>.workers.dev
   FRIENDS_NETWORK=my-network
   ```

   `FRIENDS_BACKEND` is the Worker's URL: the bundle connects there, and the Worker accepts only tokens made for it. `FRIENDS_NETWORK` is the network whose servers may call it. `vite build` stops until both are set.

3. **Build and deploy the Worker** with your own Cloudflare login:

   ```sh
   bun run build                # vite build: dist/friends.js, dist/minekube.json, dist/friends/ with the wrangler.json it wrote
   bunx wrangler login
   bunx wrangler deploy         # deploys dist/friends/, the Worker with its Durable Object
   ```

   If Cloudflare gives the Worker another URL than you wrote in `.env.production`, fix `FRIENDS_BACKEND` and run both commands again.

4. **Roll out the lobby bundle** to your network's lobbies:

   ```sh
   mk deploy prod
   ```

Each lobby server connects to the Worker when the bundle starts, and again with a new token whenever the connection drops. It offers the token as the WebSocket's second protocol (`friends, <token>`), so it stays out of URLs and logs. The Worker closes a connection when its token runs out, at most 5 minutes after it was made, and takes the players that connection announced offline with it; a player a newer connection announced stays online. So a minute before the token runs out, the lobby opens a new connection with a new token, announces the players on it there (`Joined`), and only then closes the old one: the players never show as offline. It announces them on every connection, also when one dropped and it connected again.

## What the Worker trusts

- **The instance ID, verified.** The Worker accepts a token of its network's issuer, made for its own URL, at most 5 minutes old, and signed by the key it names (`kid` must be `sub`, as every member's key is in the key set). The instance ID (`sub`) is the server.
- **A member server vouches for its players.** Only the server knows who joined it (in online mode, as Mojang checked them), so the backend believes what it says about them: that a player with this UUID and name joined, left, or wants a friend. It asks for or changes friends only of players the server said joined it (`Add` and `List` for a player on another server fail with `NotHere`), and a name stays with the player who has it until that player joins under another, so a second player who says the same name doesn't take it. That is no guard against a dishonest member: a server can say any player joined it, and then add and list friends for that player, or announce them under another name and so free their name for someone else. That is what vouching means. Every server of the network runs the network's bundles; one you don't trust to say who plays on it doesn't belong in the network.
- **Labels as a hint.** The token's labels (`stage` above) are the server's own claim, fine to show or to tell lobbies from arenas, but a server with a changed connector can claim any. To let only some servers do more, keep their instance IDs in the Worker's configuration and check `caller.instance` against them.
- **A server that left.** The Worker reads the network's key set again at most a minute after it last did (`cacheMaxAge` in `worker/index.ts`), so a server you removed can't connect after that minute. A connection it already has closes 5 minutes after its token was made, whatever `exp` the token says, so a removed server is gone after six and a half minutes at most (the minute, 5 minutes, and 30 seconds of clock tolerance).
- **One network.** The Durable Object's storage keys are players alone (`friends:<uuid>`, `player:<uuid>`, `name:<name>`), not scoped by issuer: one Worker serves one network. To serve several, trust each network's issuer, and give each its own Durable Object (`idFromName(issuer)`) or put the issuer into every key, or a server of one network could change the friends of another's players.

## What is next

- Players moving between servers: the Worker tells a server to send a player elsewhere, over the same connection.
- A Worker that is itself a member of the network, to ask the Minekube API which servers there are.
- An end-to-end test with real clients, as the other examples have.
