# Friends

A friends list for a Minecraft network, as your own backend on Cloudflare: a Worker with a Durable Object holds who is friends with whom and who is online where, and a lobby bundle on each Paper server calls it with Effect RPC over a WebSocket. Players type `/friend add <name>` and `/friend list`, and see their friends online when they join.

The Worker knows which server calls it from the server's [instance token](https://minekube.com/guide/networks/instance-tokens): the bundle asks for one with `Instance.token`, the Worker verifies it against the network's public keys. There is no secret in the bundle and nothing to register; a server that joins the network can call the Worker, a server that leaves can't.

| Path | Is |
| --- | --- |
| `src/FriendsApi.ts` | The calls between lobby and Worker, an Effect `RpcGroup` both sides import |
| `src/Lobby.ts` | The lobby's rules, with Stories in `src/Lobby.test.ts` |
| `src/game.ts` | The lobby bundle: Paper events and `/friend` become messages, Commands call the Worker |
| `src/Backend.ts` | The RPC client: one WebSocket to the Worker, a new instance token on each connect |
| `worker/index.ts` | The Worker: checks the token, hands the connection to the Durable Object |
| `worker/Caller.ts` | Verifies an instance token with [jose](https://github.com/panva/jose) |
| `worker/Friends.ts` | The backend in the Durable Object: friendships in its storage, who is online in memory |
| `vite.config.ts` | `cloudflare()` and `minekube()` side by side |
| `wrangler.jsonc` | The Worker and its Durable Object |

## Run it on your machine

You need the Minekube CLI (`mk`) and Java, as for any Minekube project. Three terminals, from this folder:

```sh
mk registry          # the registry on your machine, http://localhost:4776
mk server            # the dev server; dev.join in vite.config.ts puts it into the network "friends"
bun run dev          # vite dev: the Worker on http://localhost:8787 in workerd, the bundle onto the dev server
```

`bun run dev` runs `vite dev` with Node: Cloudflare's plugin cannot start `workerd` from Bun. `mk dev .` builds and installs the bundle too, but without the Worker.

Join the dev server with two accounts (it is in online mode while it is in a network), and `/friend add` one from the other. `bun test` runs the rules, the backend and the token checks without any server.

In development the bundle connects to `http://localhost:8787` and the Worker trusts the issuer of the network `friends` at the local registry, `http://localhost:4776/n/friends`.

## Deploy it to your own Cloudflare account

The Worker runs on your account; Minekube has no part in it. The Worker fetches your network's public keys from the registry, so the network has to be on a registry the Worker can reach, such as Minekube's or one you host.

1. **Point the project at your registry.** Add `registry` to `project` in `vite.config.ts` (or set `MINEKUBE_REGISTRY`): Minekube's, `https://registry.g.minekube.net`, or your own. Add a target for the lobby bundle too:

   ```ts
   const project = {
     bundles: { friends: { platform: "paper", entry: "src/game.ts" } },
     registry: "https://registry.example.com",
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
   bun run build                # vite build: dist/friends.js, dist/minekube.json, dist/friends/ for Wrangler
   bunx wrangler login
   bunx wrangler deploy         # deploys dist/friends/, the Worker with its Durable Object
   ```

   If Cloudflare gives the Worker another URL than you wrote in `.env.production`, fix `FRIENDS_BACKEND` and run both commands again.

4. **Roll out the lobby bundle** to your network's lobbies:

   ```sh
   mk deploy prod
   ```

Each lobby server connects to the Worker when the bundle starts, and again with a new token whenever the connection drops. The Worker sees each server's instance ID and labels (`stage` above), so it can tell lobbies from arenas without any configuration of its own.

## What is next

- Players moving between servers: the Worker tells a server to send a player elsewhere, over the same connection.
- A Worker that is itself a member of the network, to ask the registry which servers there are.
- An end-to-end test with real clients, as the other examples have.
