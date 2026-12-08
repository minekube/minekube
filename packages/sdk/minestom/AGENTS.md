# @minekube/minestom

The SDK games on Minestom import: `Minestom` (`make`, `mount`, `component`, `event` and `command` subscriptions, scoped `on`, `register`, `future`), the `MinestomServer` service, `MinestomHost`, `sleepWhenEmpty`, `fromJava` and `toJava`. Checked in its own program (`tsconfig.minestom.json`), since its `Java` global is Minestom's.

- **The Effect way first,** as in `packages/sdk/paper/AGENTS.md`: timers, resources, settings, services, data and errors are Effect's, and this package implements what they need on Minestom underneath (the clock and scheduling on the runtime's thread, scoped `EventNode`s, tasks and commands). A `Minestom.*` helper is only for what Effect has no concept of, and its doc comment says why.
- Worlds are the game's own `Instance`s. A blocking Minestom call on the bundle thread (`join`, `setBlock` on an unloaded chunk) can starve a JS generator Minestom waits for: games use `Minestom.future` (`apps/runtimes/minestom/AGENTS.md`).
