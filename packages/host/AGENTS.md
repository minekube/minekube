# @minekube/host

The SDK for hosts of managed instances (`docs/cloud-games.md`): `Host.make` (`capabilities`, `reconcile`, `inventory`, `observe`) and `Host.run` (one socket per network, one queue per instance with backoff, batched observations, orphans removed only on a fresh `Snapshot` or a 403 or 410), `HostConnection` (`layer`, `tokenFile`). The messages are `packages/network/src/Instances.ts`.

- Two hosts run on it: the process host (`tools/minekube-cli/host.ts`, `mk daemon --host` and `mk dev`; its journey is `host.e2e.ts`, `bun run test:e2e:host`) and Cloud Games' Kubernetes host (`packages/host-kubernetes`, deployed by `infra/src/CloudGames.ts`).
- **The Effect way first:** a host is a `Layer` of services with scoped resources (sockets, processes, watches), retries are `Schedule`s, failures are `HostError`s, and tests drive time with `TestClock`.
