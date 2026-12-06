# Servers on demand: managed instances

A network runs **managed instances** for you: a name, a spec (platform, version, memory, volumes), labels and whether it should run. A host the network was granted starts it. Use them for a server per round or match (from code) and for fixed servers like a lobby (`instances` in `vite.config.ts`). Servers you run yourself that joined the network are **joined instances**; `mk instances list` shows both.

## Prerequisite: a host

Without a granted host, every `ensure` fails with `NoHost`. Locally, grant the local host to the dev network once: `mk hosts grant host --network dev --max-running 4 --max-memory-mib 8192`. Granting needs an admin of the API; at the local API `mk` is that admin. Against a real network, ask the user.

## A kind, in code

```ts
// src/Bedwars.ts, imported by the bundle that starts rounds and by the round's bundle
import { Instance } from "@minekube/paper"; // or @minekube/minestom
import { Schema } from "effect";

export const Bedwars = Instance.define("bedwars", {
  input: Schema.Struct({ map: Schema.Literals(["castle", "desert"]) }),
  spec: { platform: "paper", version: "26.3", resources: { memoryMiB: 2048 }, startWithin: 60 },
  labels: { game: "bedwars" }, // picks the bundles its servers run, like a deployment's selector
});
```

- Start one: `yield* Bedwars.ensure("bedwars-7f3a", { map: "castle" }, { initially?, labels?, spec?, wake? })`. Needs the `Instances` service: in a bundle `Effect.provide(Instances.layerSelf)` (from `@minekube/paper`), which goes through the server's connector, signed with its key, no token. Idempotent: the same name and spec answers the existing one; another spec fails with `Conflict`.
- Read it on the round's server: `const { map } = yield* Bedwars.input`. Fails with `NotManaged` (a joined server), `WrongDefinition` (another kind), `InvalidInput` (the schema refuses), `SelfUnknown` (the connector has not heard from the API within 10 s).
- Wait: `yield* instances.ready(name, "1 minute")` (fails with `Failed` or `Timeout`); `instances.watch(name)` is a `Stream` of each change; `instances.watch({ selector })` a `Stream` of the list (`{ resourceVersion, instances }`) on each change of what it shows. `instances.list(selector?)` answers that list once. A watch fails with `Rejoined` once the server joins another network; a server has 8 long-polls at once between all its watches and `ready` calls and queues the rest, so share one watch instead of starting one per player.
- Stop or replace: `instances.set(name, { desired: "Stopped" })`, `instances.set(name, { spec, force: true })`. Compare-and-set: pass `ifRevision: record.revision` from the record you read, and a change made meanwhile fails with `Conflict` instead of being overwritten (`revision` moves with spec, desired state, labels and a wake, not with status); delete: `instances.delete(name)` (volumes stay). `Instance.self` says which instance the bundle runs on (`name`, `generation`).
- Instance names are DNS labels: lowercase letters, digits, `-`, at most 63. Players reach one at `<name>.<network>.<domain>`.

## Refusals (tagged errors, use `Effect.catchTag`)

| Tag | Means |
|---|---|
| `NoHost` | The network has no host yet: `mk hosts grant`. |
| `OverQuota` | The grant is used up (running count, memory, volumes). |
| `Occupied` | Players are on it: it does not stop or take a new spec unless `force: true`, which disconnects them. |
| `Conflict` | Another spec under that name, a stale `ifRevision` or generation, or being deleted. |
| `Unsupported` | No host of the network runs that platform version or class. |
| `NotFound` | No such instance. |
| `Rejoined` | A watch's server joined another network: start a new watch. |
| `ApiError` | Anything else; its message says what. A `429` is waited out by the service itself. |

## Fixed instances in vite.config.ts

```ts
minekube({
  bundles: { lobby: { platform: "paper", entry: "src/lobby.ts" } },
  paper: { version: "26.3" },
  instances: { lobby: { platform: "paper", resources: { memoryMiB: 2048 }, labels: { "minekube.com/entry": "true" } } },
});
```

Fields: `platform`, `version` (default: the project's `paper.version`/`minestom.version`), `resources.memoryMiB` (256-65536), `resources.cpuMilli`, `volumes` (`{ "/data": { name, sizeMiB } }`), `class`, `startWithin`, `labels`, `wake` (`onRoute` default: a login starts it; `manual`). `mk deploy` ensures them in the target's network before uploading and fails on a refusal; `mk dev` ensures them in `dev.join`'s network, else the local dev network `dev`, and only warns. Each is created stopped. A changed spec replaces it, refused with `Occupied` while players are on it unless `--replace-instances`. One removed from the config stays; `mk deploy` names it.

## CLI

`mk instances list [-l selector] [-w]|get|ensure|start|stop|replace|delete|watch --network <n>` (`--if-revision` on start, stop, replace) and `mk hosts list|grant|revoke` (`--max-instances`); `--help` on each names its flags. They call the same API the SDK does, local and remote alike.
