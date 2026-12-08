# @minekube/velocity

The SDK proxy bundles import: `Velocity` (`make`, `mount`, `component`, `event` and `command` subscriptions, scoped `on`, `register`, `channel`, `future`), the `VelocityServer` service, `VelocityHost`. Checked in its own program (`tsconfig.velocity.json`), since its `Java` global is Velocity's.

- **The Effect way first,** as in `packages/sdk/paper/AGENTS.md`: timers, resources, settings, services, data and errors are Effect's, and this package implements what they need on Velocity underneath. A `Velocity.*` helper is only for what Effect has no concept of, and its doc comment says why.
- `Velocity.event(..., { result })` sets the event's result while Velocity waits for the handler (the host listens through `EventTask.withContinuation`), only for events that became a message. `Velocity.command` builds a Brigadier literal and registers it through `VelocityHost.register`, owned by the revision.
- Minekube's own proxy features (`/lobby`, kicks, routing) are bundles on this SDK, like everyone's. What a developer of proxy bundles sees is the public skill's `references/proxy-bundles.md`; keep it true.
