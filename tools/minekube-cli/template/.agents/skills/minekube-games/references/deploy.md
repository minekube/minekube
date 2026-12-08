# Building and deploying

## `vite.config.ts`

A project is a Vite project. `minekube()` from `@minekube/vite` names what it builds and where it goes; nothing is found by convention:

```ts
import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: {
        arena: { platform: "paper", entry: "src/game.ts" },
        lobby: { platform: "velocity", entry: "proxy/velocity.ts" },
      },
      targets: {
        canary: { network: "play", selector: "game=arena,channel=canary", bundles: ["arena"] },
        prod: { network: "play", selector: "*" },
      },
    }),
  ],
});
```

| Field | Means |
|---|---|
| `bundles.<name>` | One bundle: `platform` is `paper`, `velocity` or `client`; `entry` is the module whose default export is the bundle. `<name>` is its file on a server (`<name>.js`): lowercase letters, digits, `-`, `_`; not `client` or `ssr`. |
| `paper`, `velocity` | The platform version the project's bundles of that platform are built for, required when it has one: `{ version: "26.3" }` as PaperMC names it, optional `build: 273` to pin a build, optional `plugins: ["net.luckperms:api:5.5"]` to type other plugins' APIs ([Paper API](paper-api.md)). `mk types` generates `types/` for it, `mk server` runs it, `dist/minekube.json` records it. One per platform, not per bundle. |
| `targets.<name>` | Where `mk deploy` goes: a `network` and a required `selector`, `"*"` for every server of it or a label selector like `channel=canary`. `bundles: ["arena"]` uploads only those bundles, as a version of their own; without it every bundle that runs on servers. `strictVersions: true` refuses to deploy while a server it picks runs another platform version. |
| `instances.<name>` | A fixed server the network runs, like a lobby: `platform`, `resources.memoryMiB`, optional `version`, `volumes`, `labels`, `wake`. `mk deploy` and `mk dev` ensure them, created stopped ([managed instances](instances.md)). |
| `api` | The Minekube API's URL, or `local` for the one on this machine (`mk api`). Default: Minekube's. `MINEKUBE_API` and `--api` go before it, and take `local`, `staging` or a URL. |
| `dev.join` | A network the dev server joins when `mk server` starts in this folder, as `mk server --join` does. Without it everything stays on this machine. |

`targets.<name>.hostnames`, `targets.<name>.domains`, `dev.name` and `network.routes` are accepted but not built: a command that would use one stops with `not yet supported`. Remove them rather than work around it.

## A first deploy

A target is a named destination: a network and which of its servers get the bundles, like Wrangler's environments. `prod` is only a name. A project can have several (`staging` and `prod` on different networks, or one per server group with its own `bundles`); there is no other way to say where a deploy goes.

1. `mk login`, then `mk network create <name>` (`mk network list` shows the user's networks). At a terminal, `mk init` offers to create one named after the project and writes the target `prod` for it; otherwise its `vite.config.ts` has the target as a comment.
2. Add the target to `minekube()`: `targets: { prod: { network: "<name>", selector: "*" } }`.
3. `mk deploy`, or `d` in the user's `mk dev`. In `mk dev`, `d` without a target opens a panel with the user's networks or a new one and the diff to `vite.config.ts`, and writes the target only when the user confirms there. With several targets, `mk deploy` needs the name and `d` asks which.

A refused deploy says what to fix: no target, `No network <name>. Create it with mk network create <name>`, `<name> belongs to another account` (choose a network of the user's), not logged in, or `Free hosting is full right now`. The guide for people is https://minekube.com/games/deploy: point the user there when they ask how deploying works.

## Commands

| Command | Does |
|---|---|
| `mk build .` | `vite build`: `dist/<name>.js` per bundle and `dist/minekube.json` with each bundle's platform, platform version and SHA-256. |
| `mk deploy [target]` | Builds, ensures the fixed `instances` in the target's network (a changed one with players on is refused with `Occupied` unless `--replace-instances`), uploads what `dist/` holds as a version, and deploys it to the target (not needed with one target). Lists the target's servers that run another platform version than the bundles are built for, and deploys anyway; `--strict-versions` refuses instead. `--json` prints each step as a line of JSON (`built`, then `deployed` with the version and where players join) and every other line on stderr. |
| `mk versions upload` | Builds and uploads a version without deploying it: the bundles of the only target or the one `--target` names, or those of `--bundle`. |
| `mk versions list` | The 50 newest versions of the targets' networks and the selectors that run each; `--full` prints whole ids. |
| `mk versions deploy <id> --target <name>` | Deploys an uploaded version; the 12-character id `mk` prints is enough. |
| `mk deployments list` | What runs where, since when, by whom, and the version each ran before. |
| `mk rollback [id] --target <name>` | Back to the version the target ran before (twice goes forward again), or to the one named. Checks platform versions as `mk deploy` does; `--strict-versions` refuses. |
| `mk undeploy [target]` | Ends the target's deployment; its servers keep what other deployments give them, the version stays. The deployment's history goes too: `mk rollback` then needs the version named. |

- `--bundle <name>` (repeatable, on `mk deploy` and `mk versions upload`) picks the bundles in place of the target's. `--selector <selector>` (on `mk deploy`, `mk versions deploy`, `mk rollback`, `mk undeploy`) names the servers in place of the target's selector; the network still comes from the target. Prefer a target in `vite.config.ts` for anything deployed more than once.
- Before a selector gets a version, `mk` names each bundle its servers run now that the new version leaves out. As an agent it refuses: deploy that bundle too (`--bundle`, or the target's `bundles`), or pass `--yes` only when taking it off those servers is what the user wants. `--selector` on a selector with a deployment warns which version it replaces.
- `--message` and `--tag` describe a version (100 and 25 characters); by default the last git commit's subject and its hash (12 characters, `-dirty` with uncommitted changes).
- A version is named by the hash of its bundles: the same build is the same version. Client bundles are never uploaded.
- Every server whose labels match a deployment's selector runs its bundles and swaps them in with players connected, as the dev server does. For two deployments with a bundle of the same name, the newer wins. A selector has one deployment: deploying to it again replaces its version.
- Different bundles on different servers: one target per server group, each with its `selector` and `bundles` (`lobby: { selector: "stage=lobby", bundles: ["lobby"] }`, `arena: { selector: "game=arena", bundles: ["arena"] }`). Label keys are free (`game`, `stage`, `server` mean nothing special); only `minekube.com/` keys are Minekube's.
- A deploy that reached too many servers: `mk deployments list` shows it, `mk undeploy <target>` ends it and each server keeps what other deployments give it. `mk rollback` helps only when the selector ran a good version before.
- Deploying needs a network you own (`mk login`, `mk network create`) and servers in it. Against the local Minekube API, `mk` is its admin and needs no login.
- At Minekube's API, `https://api.minekube.com`: `mk login` has the user join the hub `play.g.minekube.net` for a code, and players join a network at `<network>.g.minekube.net`. Fixed `instances` run there on Cloud Games, Minekube's host, which each account's first network gets with a free quota ([Cloud limits](https://minekube.com/cloud/limits)); `mk network create` says whether a new network gets it, and other networks need an admin's grant. An API you run yourself has no host by default: there `mk deploy` fails with `NoHost` until its admin grants one ([hosts](https://minekube.com/cloud/hosts/)).

## Rules

- **Local first.** Run `mk api` and deploy there before pointing `api` at Minekube's or another one. Every command works the same against both.
- **Ask before you deploy for real.** Deploying to a network other people play on is the user's decision. Show the target and the version, and wait for a yes.
