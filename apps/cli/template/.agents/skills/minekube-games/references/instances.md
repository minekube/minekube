# Servers on demand: managed instances

A network runs **managed instances** for you: a name, a spec (platform, version, memory, volumes), labels and whether it should run. A host the network was granted starts it. Use them for a server per round or match (from code) and for fixed servers like a lobby (servers declared in the stack). Servers you run yourself that joined the network are **joined instances**; `mk instances list` shows both.

## Prerequisite: a host

Without a granted host, every `ensure` fails with `NoHost`. Locally, `mk dev` in a project whose stack declares servers does it: it starts the local API and relay unless they run, grants the local process host to the dev network, and runs it, so the instances run as server processes on this machine. To offer other limits: `mk hosts grant host --network dev --max-running 4 --max-memory-mib 8192` (`--until` ends the offer). A network runs on a host where both agree: the host's owner grants (`mk hosts grant`), and the network's owner says it uses the host (`mk access add uses host:<host> --network <n>`). At the local API `mk` is the admin of both. At Minekube's API, each account's first network gets Cloud Games, Minekube's host, with a free quota ([Cloud limits](https://minekube.com/cloud/limits)), and other networks need an admin's grant and `uses`; an API you run yourself has hosts owned by accounts ([hosts](https://minekube.com/cloud/hosts/)).

## A round, in code

A round is a spec plus an input only that server gets. Put the input's schema in a module both the bundle that starts rounds and the round's bundle import:

```ts
// src/Bedwars.ts
import { Instance, Paper } from "@minekube/paper"; // or @minekube/minestom
import { Schema } from "effect";

export const BedwarsInput = Schema.Struct({ map: Schema.Literals(["castle", "desert"]) });
export const spec = Paper.spec({ memoryMiB: 1536, startWithin: 120 }); // platform and version come from the package
```

- Start one: `yield* instances.ensure("bedwars-7f3a", { spec: { ...spec, input: yield* Instance.encode(BedwarsInput, { map: "castle" }) }, labels: { game: "bedwars" } })`. The request is the Minekube API's `ensure` request, the same one a `Minekube.Instance` of the stack takes. Needs the `Instances` service: in a bundle `Effect.provide(Instances.layerSelf)` (from `@minekube/paper`), which goes through the server's connector, signed with its key, no token. Idempotent: the same name and spec answers the existing one; another spec fails with `Conflict`. The input goes only to that server, never to its host. `labels` pick the bundles its servers run, like a deployment's selector.
- Read it on the round's server: `const { map } = yield* Instance.input(BedwarsInput)`. Fails with `NotManaged` (a joined server), `InvalidInput` (the schema refuses), `SelfUnknown` (the connector has not heard from the API within 10 s). There are no kinds or templates: the schema and the spec are what you share.
- Wait: `yield* instances.ready(name, "2 minutes")` (fails with `Failed` or `Timeout`); `instances.watch(name)` is a `Stream` of each change; `instances.watch({ selector })` a `Stream` of the list (`{ resourceVersion, instances }`) on each change of what it shows. `instances.list(selector?)` answers that list once. A watch fails with `Rejoined` once the server joins another network; a server has 8 long-polls at once between all its watches and `ready` calls and queues the rest, so share one watch instead of starting one per player.
- Stop or replace: `instances.set(name, { desired: "Stopped" })`, `instances.set(name, { spec, force: true })`. Compare-and-set: pass `ifRevision: record.revision` from the record you read, and a change made meanwhile fails with `Conflict` instead of being overwritten (`revision` moves with spec, desired state, labels and a wake, not with status); delete: `instances.delete(name)` (volumes stay). `Instance.self` says which instance the bundle runs on (`name`, `generation`).
- Instance names are DNS labels: lowercase letters, digits, `-`, at most 63. Players reach one at `<name>.<network>.<domain>`.

## Sleep when empty

`src/sleep.ts` makes the game's server stop itself once no player has been on it for 10 minutes; the next login wakes it (the relay holds the player on "Logging in…" until it is ready, up to 120 s; only with `wake: "onRoute"`, the default). `src/game.ts` runs it next to the game:

```ts
// src/sleep.ts
export const sleep = sleepWhenEmpty("10 minutes").pipe(Effect.provide(Instances.layerSelf)); // from @minekube/paper or @minekube/minestom
// src/game.ts
export default Paper.make(Effect.gen(function* () {
  yield* Effect.forkScoped(sleep);
  return yield* Paper.mount(RoundGame, {}).pipe(Effect.provide(Commands));
}));
```

- It counts players every 10 s on the server thread (online, plus those who joined since the last count; on Minestom also those configuring). When it first counts none it reads the instance's `revision`; after the idle time it calls `set(name, { desired: "Stopped", ifRevision })`. A change made meanwhile (`Conflict`) or players the connector reports (`Occupied`) keep it running and the time starts over. A player who joined during the stop makes it start the instance again at its own stop's revision.
- On a server that is no managed instance (`mk server`, an invite) it does nothing. API failures are logged as warnings, never fail the game. It logs `<name> goes to sleep: no player for 10m` when it stops.
- To count differently (no spectators, no AFK players): `Sleep.whenEmpty(after, players)` with `players` an `Effect<number>`. For another policy, copy `node_modules/@minekube/runtime/src/Sleep.ts` into `src/` and change it; keep `ifRevision` and the `Occupied` handling.

## Refusals (tagged errors, use `Effect.catchTag`)

| Tag | Means |
|---|---|
| `NoHost` | The network has no host both agree on: the error says which half is missing (the network does not use the host: `mk access add uses host:<host>`; the host offers nothing, or its offer ended: `mk hosts grant`; [hosts](https://minekube.com/cloud/hosts/)). |
| `OverQuota` | The grant is used up (running count, memory, volumes), or, as a condition in `mk instances get`, an instance still asked to run waits because the host's grants have room for fewer than the network asks: the higher `priority` (`--priority` on `ensure` and `replace`, `mk instances priority`) runs first. Its `NoGrant` and `GrantExpired` conditions say the host's offer is missing or ended; the instance runs again once it is back, with nothing redeployed. For a server of the stack, the error names the limit (`maxVolumeMiB`, ...) and what the grant allows: lower that number in its spec. A free grant at Minekube runs 1 server with 1536 MiB and keeps 2048 MiB of volumes, which `mk init`'s `main` fits. |
| `Occupied` | Players are on it: it does not stop or take a new spec unless `force: true`, which disconnects them. |
| `Conflict` | Another spec under that name, a stale `ifRevision` or generation, or being deleted. |
| `Unsupported` | No host of the network runs that platform version or class. |
| `NotFound` | No such instance. |
| `Rejoined` | A watch's server joined another network: start a new watch. |
| `ApiError` | Anything else; its message says what. A `429` is waited out by the service itself. |

## Servers in the stack

A lobby or an SMP world is always there. Declare it in `alchemy.run.ts` with the same request `ensure` takes (`spec`, `labels`, `wake`, `initially`); the resource's id is the server's name:

```ts
const lobby = yield* Minekube.Instance("lobby", { network, spec: Paper.spec({ memoryMiB: 1536 }), labels: { stage: "lobby" } });
yield* Minekube.Route("Entry", { network, hostname: "@", to: lobby });
yield* Minekube.Deployment("Lobby", { bundles: [yield* Lobby], network, on: [lobby] });
```

`Paper.spec` and `Minestom.spec` take `memoryMiB` (256-65536), `cpuMilli`, `volumes` (`{ "/data": { name, sizeMiB } }`), `properties`, `class`, `startWithin` and `version` (default: the platform package's, which `mk upgrade` moves). `properties` are JVM system properties (at most 16; `mk instances ensure --property`). `wake` is `onRoute` (default: a login starts it), `manual`, or `always` (it runs and restarts after a crash, only where the grant allows it: otherwise it runs as `onRoute` and the condition `WakeLimited` says why, in `mk instances get` and the plan). The plan checks the server against what the network's hosts announce (`GET /v1/networks/:network/hosts`) and refuses what the API would. `mk deploy` ensures them before uploading and fails on a refusal; `mk dev` ensures them in the local dev network and deploys each build that changed to them, and a login at the relay port it prints wakes one. A new spec is a new generation: the host replaces the server, volumes stay, and with players on it the API refuses (`Occupied`) unless `force: true`. A server you take out of the stack is deleted by the next deploy; one your code ensured is the code's, and the stack leaves it. The entry is the stack's `Minekube.Route` with the hostname `@`.

## CLI

`mk instances list [-l selector] [-w]|get|ensure|start|stop|replace|delete|watch --network <n>` (`--if-revision` on start, stop, replace), `mk instances priority <name> <n>` and `mk hosts list|create|get|enroll|grant|revoke|revoke-key|delete` (`--max-instances`); `--help` on each names its flags. They call the same API the SDK does, local and remote alike.
