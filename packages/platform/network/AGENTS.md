# @minekube/network

A network as the registry has it, and the Minekube API, shared by `mk`, `@minekube/alchemy`, the API, the hub, the hosts and `infra`: `Registry` (the messages between connectors, relays and the API, as Schemas), `MinekubeApi` (the `HttpApi` that `apps/platform/api` serves and `mk` calls), `Instances` (managed instances: `InstancesApi`, `GrantApi` and the hosts' messages), `InstancesClient` (the `Instances` service games use), `LabelSelector`, `Connector`.

- An endpoint is declared here first, as an Effect `HttpApi` with Schemas and tagged errors; the API, `mk` and, where it belongs to a project, its `@minekube/alchemy` resource follow in the same change (root `AGENTS.md`, "One capability, three surfaces"). How the API answers and refuses is `apps/platform/api/AGENTS.md`.
- Rust reads the wire through `packages/connect/connect-wire/registry.schema.json`, which `bun packages/platform/network/scripts/registry-schema.ts` writes from `Registry.wire`; never edit it, CI fails on a diff.
