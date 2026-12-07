---
title: 'The new Minekube: from a save to players'
description: 'Minekube is now one platform for Minecraft: Connect for networking, Games for TypeScript and Effect on any server, and Cloud for hosting, with one mk CLI and one API. Here is what you can build with it today.'
category: Product
# Placeholder: set to the day of the production launch. The post stays a draft until then.
# Before publishing: mk dev runs the local API, relay and host only from a Minekube checkout today
# (tools/minekube-cli/dev.ts); the release must ship them, or the mk dev paragraph needs a note.
date: 2026-12-07
draft: true
imageUrl: '/blog/the-new-minekube/preview.jpeg'
imageAlt: 'The Minekube logo above three parts that work together: Connect, Games and Cloud.'
imageWidth: 1600
imageHeight: 840
author:
  name: Robin Brämer
  role: Founder
  href: 'https://github.com/robinbraemer'
  imageUrl: 'https://github.com/robinbraemer.png'
---

The first Minekube Connect website called Minekube "the Cloudflare for Minecraft". With Connect, Games and Cloud, that now holds for the whole stack. They are one platform, with one `mk` CLI and one API.

<!-- more -->

This post covers what the platform is, what a developer can do with it today from the first command to players in the world, the numbers we measured, and what comes next. If you use Minekube Connect today, nothing changes for you; the [last section](#if-you-use-minekube-connect-today) explains why.

## One platform in three parts

- **[Connect](/networks/)** is networking. Servers join a network with a key of their own, players reach it at `<network>.g.minekube.net` through Minekube's relays, and no server needs an open port.
- **[Games](/games/overview)** runs your code inside the servers: TypeScript and Effect, against the real APIs of Paper, Velocity and Minestom, swapped in while players stay connected.
- **[Cloud](/cloud/)** runs the servers, if you do not want to run them yourself. Servers sleep when nobody plays and wake when someone joins.

Each part works on its own, and they are built to work together. The Minekube plugin carries Connect's connector and the Games runtime, so a server with it is reachable and runs your game.

Every capability is an HTTP API first. The `mk` CLI only calls that API, and what belongs to a project is declared in its `vite.config.ts`. You, your scripts and your coding agent can do the same things.

## From an idea to players

Here is the whole path, as it works today.

**Log in and create a project.** `mk login` signs you in with your Minecraft account: you join the Minekube hub at `play.g.minekube.net`, which gives you a one-time code. `mk init` creates a project with a small game, its tests, and a server that belongs to it:

```sh
mk login
mk init my-game
cd my-game
```

**Develop locally, the way it runs in production.** `mk dev` builds your game and runs the same Minekube API, relay and host on your machine that Minekube runs for players. Save a file and the running server swaps your game in about a second or two, while you stay connected. The project's server sleeps until someone joins: your login through the local relay wakes it, the relay holds you at "Logging in…" until it is ready, and the game puts it back to sleep after 10 minutes without players. That sleep is code in your project, `src/sleep.ts`, so you can change it.

**Deploy.** `mk deploy` uploads a version of your bundles and points the network at it. Every server whose labels match swaps it in. A rollback is one command too.

**Players join.** Players type `my-game.g.minekube.net` into Minecraft. The relay reads the address, finds a server of your network and passes the connection to it over the connection the server opened itself. There is no port to forward and no IP address to share.

### Where the servers run

You choose, and you can change your mind later without changing your game:

- **Bring your own servers.** Install the Minekube plugin on any Paper or Velocity server, at home, at a hoster or in your own cluster. It joins your network and runs the bundles you deploy.
- **Let Cloud Games run them.** Cloud Games is Minekube's host for the servers your project declares or your code starts. Each server gets its own memory and an optional volume that keeps its world, and costs nothing while it sleeps. Every server runs in a sandbox of its own. Each account's first network gets it, with a free quota for a small game; a free server with no player on it for 10 minutes sleeps.
- **Write your own host.** A host is the program that starts and stops a network's servers. Cloud Games' host and the one in `mk` are both built on `@minekube/host`, the same SDK you can use for your own machines or a hoster's API.
- **Run your own relay**, or the whole stack. The API, the relay and the hosts are open source under the MIT license, and Minekube deploys the same code. See [Self-host the Minekube API and relay](/relays/self-host). Hosting companies can build on the same parts; [Who it's for](/fundamentals/paths/hosting) shows how.

### Games start servers from code

A server in Minekube is a managed instance: a name, a spec and a desired state in the API. A lobby can start a Bedwars round with a typed input, wait until it is ready, and send the party there:

```ts
yield* Bedwars.ensure(round, { map: "castle", teams: 4 })
yield* (yield* Instances).ready(round, "2 minutes")
```

When the round ends, the round's own code deletes it. Matchmaking, pools and schedules are code of yours on top of these primitives, not settings of ours. [Start servers from code](/games/write/instances) shows the whole example.

## What we measured

Every number here comes from our own runs with a real Minecraft client. A start is timed from the login to the player in the world:

| What | Where | Time |
| --- | --- | --- |
| A save, until the running server swaps it in | Your machine | About 1&nbsp;to&nbsp;3&nbsp;s |
| A cold start of a Paper server, through the relay | A fast laptop | About 8&nbsp;s |
| A sleeping Minestom server, woken by a login | Our cluster | About 15&nbsp;s |
| A sleeping Paper server, woken with its world | Our cluster | About 40&nbsp;s |

Our cluster's cores are slower than a laptop's, and a server there has a share of a machine, not a whole one. A Paper server on a new volume or a new machine takes longer; [How Cloud Games runs instances](/cloud/hosts/cloud-games#how-long-a-start-takes) has every case. We will keep publishing these numbers on the [Performance](/fundamentals/performance) page as they change.

## Why it works this way

Some of the choices behind the platform look unusual at first: servers that join with a key instead of a password, a relay that only passes bytes, a sleeping server that is simply stopped. We wrote down each decision, with the alternatives we weighed and the tradeoffs we accept, in [Why it works this way](/fundamentals/design/). The principles behind all of them are in [How we build Minekube](/philosophy).

## What comes next

- **A new dashboard** for networks, servers, versions and players, on the same API as the CLI.
- **AI agents** that build, test and operate games with you, with the same permissions and the same API as you. Coding agents already write and test games with the tools in every project.
- **The control plane** for Minecraft communities that we [described in July](/blog/minekube-control-plane), now on this platform.
- **More room on Cloud Games:** paid tiers beyond the free quota, for more networks and bigger games, and machines of its own.
- **Scale**, step by step: more relay regions, and the work that lets a network start hundreds of rounds a minute before we invite networks that need it.

## If you use Minekube Connect today

Nothing breaks. The Connect plugin, your `<endpoint>.play.minekube.net` addresses, [connect.minekube.com](https://connect.minekube.com) and the dashboard at [app.minekube.com](https://app.minekube.com) keep working as they do today. The new platform uses its own names, under `g.minekube.net`, so it takes nothing from yours.

When the new platform has everything Connect does for you, we will publish a migration path, and you decide when to move.

## Try it

- **[Games quick start](/games/quick-start):** create a project and change a game while you play it.
- **[Networks](/networks/get-started):** make a network and let your servers in.
- **[Why it works this way](/fundamentals/design/):** the reasoning behind every part.

Tell us what you build, and what is missing, in the [Minekube Discord](https://minekube.com/discord).
