# Running for players

The dev server is for you. Players play in a network: Minekube's relays put them on its servers, which need no open port, at `<network>.g.minekube.net`. The same commands work against the Minekube API on your machine (`mk api`) and against Minekube's (`https://api.minekube.com`), which `mk` uses by default; pass `--api local` (or set `MINEKUBE_API`) to work against the local one.

## The network

```sh
mk login                     # your Minecraft account: join the hub at play.g.minekube.net for a code
mk network create <network>  # players join it at <network>.g.minekube.net
```

## Where the servers run

- **Minekube Cloud (Cloud Games).** The servers the stack declares (`Minekube.Instance`; a project from `mk init` has `main`) run there as managed instances: `mk deploy` ensures them, a player's login wakes one, and `sleepWhenEmpty` in `src/sleep.ts` stops it again. Each account's first network gets it with a free quota, whose servers also stop after 10 minutes with no player; [Cloud limits](https://minekube.com/cloud/limits) say what one network may run. On an API you run yourself there is no host until its admin grants one, and `mk deploy` fails with `NoHost` ([hosts](https://minekube.com/cloud/hosts/), [managed instances](instances.md)).
- **Your own machine as the host.** `mk daemon --host` runs a network's managed instances as processes, where the host (an account's, with a key of its own: `mk hosts create`, `mk hosts enroll`) offers the network room (`mk hosts grant`) and the network says it uses the host (`mk access add uses host:<host>`). That is what `mk dev` does locally.
- **A server you run yourself.** Any Paper or Velocity server with the Minekube plugin joins the network with an invite (`mk network invite`), then deployments reach it by its labels.

`references/akua-paper-server/` is an older Akua Package for a Paper server; its server is reachable through legacy Minekube Connect (`<endpoint>.play.minekube.net`), not in a network. Use it only if the user asks for it.

## Deploying

`mk deploy [stage]` runs the stack: it builds the bundles, ensures its servers, uploads a version, and deploys it to the servers the stack's deployments name, which swap it in with players connected. `mk plan` shows the change first, `mk rollback` goes back. The stack, versions and every command: [building and deploying](deploy.md).

Test the revision you played: the revision in a server's log (`Installed <id> (<revision>)`) is the first 8 hex digits of the bundle's SHA-256, so equal revisions are equal bundles.

## Rules

- **Local first.** Deploy with `--api local` to the dev network before deploying to Minekube's API.
- **Ask before you deploy or spend.** Deploying to a network people play on and creating a network are the user's decisions. Show what you will run and wait for a yes.
- **The EULA is the user's.** Paper servers need the Minecraft EULA accepted; never accept it for the user.
- **No Mojang assets.** Neither your game nor anything you deploy ships Minecraft's jars, textures or logos.
