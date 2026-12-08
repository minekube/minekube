# Building and deploying

## `alchemy.run.ts`

A project is an [Alchemy](https://alchemy.run) stack. `alchemy.run.ts` declares what it builds and where it goes; nothing is found by convention. `mk init` writes it, `mk add game` and `mk add proxy` add to it:

```ts
import * as Minekube from "@minekube/alchemy";
import { Paper } from "@minekube/paper";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Game from "./src/game.ts";

export default Alchemy.Stack(
  "my-game",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const network = yield* Minekube.Network("Network", { name: stage === "prod" ? "my-game" : `my-game-${stage}` });
    // The id is the server's name; its volume is part of the spec, and the API keeps it when the server is replaced or deleted.
    const main = yield* Minekube.Instance("main", { network, spec: Paper.spec({ memoryMiB: 1024, volumes: { "/data": { name: "data", sizeMiB: 2048 } } }) });
    yield* Minekube.Route("Entry", { network, hostname: "@", to: main });
    yield* Minekube.Deployment("Game", { bundles: [yield* Game], network, on: [main] });
  }),
);
```

The stack and your code share one model: the Minekube API's requests. The props of `Minekube.Instance` are the API's `ensure` request, the same type `Instances.ensure` takes; the stack is only their declarative owner, never a second abstraction. A bundle is a class in its own module (`Minekube.Paper.Bundle<Game>()("game", { main: import.meta.url }, program)`); the stack only yields it.

| Resource | Means |
|---|---|
| `Minekube.Network` | The network players join, `<name>.<domain>`. `mk init` names it after the project for `prod` and gives every other stage a name of its own, so stages never meet. |
| `Minekube.Instance` | A server of the network; its id is its name (a DNS label). Props: `network`, `spec`, `labels`, `wake`, `initially`. The platform and its version come from the platform package's `Paper.spec` or `Minestom.spec` (`memoryMiB`, `volumes`, `properties`, `class`, `version`); `mk upgrade` moves the version ([managed instances](instances.md)). |
| `Minekube.Route` | Where players land: a hostname of the network and the instance or selector it leads to; `@` is the network's own address. The stack owns exactly its own route and refuses one someone else holds (`mk route set <hostname> <selector> --network <name> --adopt`/`--replace` take it over on purpose). |
| `Minekube.Paper.Bundle`, `Minestom.Bundle`, `Velocity.Bundle` | A bundle for one platform. Its name is its file on a server (`<name>.js`): lowercase letters, digits, `-`, `_`. A Paper bundle on a Minestom server does not compile. |
| `Minekube.Deployment` | `bundles`, `network` and `on`: instances of the stack, `"*"` for every server of the network, or a label selector like `game=arena`. Required, so a forgotten selector never deploys to everyone. |
| `Minekube.Access`, `Minekube.Oidc` | Who has a role on the network (`owner`, `admin`, `deployer`, `allocator`, `join`; without `network`, the API's own `admin` and `login_server`, an admin's to give), and which tokens of an OIDC issuer (a CI job, a cluster's service accounts) hold one: `Minekube.Oidc("ci", { network, issuer, subject })` and `Minekube.Access("Deployers", { network, role: "deployer", subjects: [ci.subject] })`. A subject is `account:<id>` (`yield* Minekube.player("Alex")` looks a Minecraft name up through the API), `oidc:<rule id>` or `Minekube.serversOf("lobby")`, the servers of another network (a `join` for them lets those servers in with the token their own network signs). The stack writes exactly its own tuples; `mk access` and `mk oidc` do the same by hand. |
| `Minekube.Host` | A host the stack's account owns, with a key of its own. Until it enrolled, `enrollmentCode` is a one-time secret (15 minutes) for the host. |
| `Minekube.Grant` | What a host offers the network, at most, and until when (`limits.until`): the host's half, written by the host's owner. The network's half is `Minekube.Access` with the role `uses` for `Minekube.host(id)`; instances run where both are written. |
| `Minekube.ServerToken`, `TrustServers`, `LoginServer` | Bindings: a bundle gets its server's tokens for your Worker; the Worker trusts only the network's servers; the API as a login server (the network needs the API role `login_server`: `Minekube.Access` without `network`, `subjects: [Minekube.serversOf(network)]`). |

The platform version comes from the platform package (`Paper.spec({ version })` pins another one as a string literal), and `mk types` reads it from the stack's source and generates `types/`; `mk server` runs that version; the build's `minekube.json` records it. One per platform, not per bundle.

## A first deploy

A stage is a name under which the stack's state is kept: `prod` is the default of `mk deploy`; `mk deploy staging` is another environment of the same stack, with the network name `my-game-staging` the template gives it.

1. `mk login`. At a terminal, `mk init` offers to create the network and writes its name into the stack for `prod`.
2. `mk plan`: what a deploy would create, update, replace or delete. Changes nothing. Show it to the user.
3. `mk deploy --yes` once the user agrees. It builds each bundle, uploads the bundles as a version of the network, creates the network and servers that are missing and rolls the version out. A second deploy with nothing changed changes nothing.

A refused deploy says what to fix: `<network> belongs to another account` (choose a network of the user's), not logged in (`mk login`), `OverQuota` (lower the number in the server's spec), or `Free hosting is full right now`. The guide for people is https://minekube.com/games/deploy: point the user there when they ask how deploying works.

## Commands

| Command | Does |
|---|---|
| `mk dev [root]` | `alchemy dev` against the local API, with the dev server, the relay and a view of the session ([dev loop](dev-loop.md)). |
| `mk plan [stage]` | `alchemy plan`: what a deploy would change. |
| `mk deploy [stage]` | `alchemy deploy`: build, upload, create what is missing, roll out. Asks at a terminal; an agent passes `--yes`. Lists the servers of the deployment that run another platform version than the bundles are built for, and deploys anyway. `--json` prints one stable summary of each resource. `--root` names the project, `--api` the API. |
| `mk destroy [stage]` | `alchemy destroy`: everything the stage holds goes, servers first; volumes (the API keeps them) and networks stay. |
| `mk versions list` | The 50 newest versions of the network and the selectors that run each; `--full` prints whole ids. |
| `mk versions deploy <id> --network <name> --selector <selector>` | Deploys a version that exists; the 12-character id `mk` prints is enough. `--strict-versions` refuses while a server runs another platform version. |
| `mk deployments list --network <name>` | What runs where, since when, by whom, and the version each ran before. |
| `mk rollback [id] --network <name>` | Back to the version the selector ran before (twice goes forward again), or to the one named. |
| `mk undeploy --network <name> --selector <selector>` | Ends that selector's deployment; its servers keep what other deployments give them, the version stays. The deployment's history goes too: `mk rollback` then needs the version named. |
| `mk instances …`, `mk hosts …`, `mk route set\|remove\|list` | Views and one-off changes of the API's own ([instances](instances.md)). |

- `mk versions`, `mk deployments`, `mk rollback` and `mk undeploy` are views and one-off changes of the API, not desired state: the next `mk deploy` makes what the stack says again. Prefer the stack for anything deployed more than once.
- Before a selector gets a version, `mk` names each bundle its servers run now that the new version leaves out. As an agent it refuses: deploy that bundle too, or pass `--yes` only when taking it off those servers is what the user wants. A `--selector` that has a deployment warns which version it replaces.
- `message` on a `Minekube.Deployment` describes each version (100 characters); by default the last git commit's subject and its hash (12 characters, `-dirty` with uncommitted changes).
- A version is named by the hash of its bundles: the same build is the same version. Client bundles are never uploaded.
- Every server whose labels match a deployment's selector runs its bundles and swaps them in with players connected, as the dev server does. For two deployments with a bundle of the same name, the newer wins. A selector has one deployment: deploying to it again replaces its version.
- Different bundles on different servers: one `Deployment` per server group (`on: "stage=lobby"` with the lobby bundle, `on: "game=arena"` with the arena). Label keys are free (`game`, `stage`, `server` mean nothing special); only `minekube.com/` keys are Minekube's.
- A deploy that reached too many servers: `mk deployments list` shows it, `mk undeploy --selector <selector>` ends it and each server keeps what other deployments give it. `mk rollback` helps only when the selector ran a good version before.
- Deploying needs the role `deployer` (an owner and admin have it) on a network (`mk login`; or a CI token an OIDC rule covers, `mk access add deployer oidc:<rule>`) and servers in it. Against the local Minekube API, `mk` is its admin and needs no login.
- At Minekube's API, `https://api.minekube.com`: `mk login` has the user join the hub `play.g.minekube.net` for a code, and players join a network at `<network>.g.minekube.net`. Servers the stack declares run there on Cloud Games, Minekube's host, which each account's first network gets with a free quota ([Cloud limits](https://minekube.com/cloud/limits)); other networks need an admin's grant. An API you run yourself has no host by default: there `mk deploy` fails with `NoHost` until its admin grants one ([hosts](https://minekube.com/cloud/hosts/)).
- Your own backend (friends, parties, a shop) is a Cloudflare Worker in the same stack, `Cloudflare.Worker` from `@alchemy.run/cloudflare`, with `Minekube.TrustServers(network)` in the Worker and `Minekube.ServerToken(worker)` in the bundle. No wrangler file.

## Rules

- **Local first.** Run `mk api` and deploy there (`--api local`) before pointing at Minekube's or another API. Every command works the same against both.
- **Ask before you deploy for real.** Deploying to a network other people play on is the user's decision. Show the plan and the version, and wait for a yes.
