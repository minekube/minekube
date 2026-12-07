# @minekube/paper

The SDK games on Paper import: `Paper` (`make`, `mount`, which is `Mount.mount` with the Paper vocabulary and recordings, `component`, `event` and `command` subscriptions, scoped `on`), the `PaperServer` service, `PaperHost`, `sleepWhenEmpty`, `fromJava` and `toJava`, `testing`.

- **The Effect way first.** Timers are `Schedule` and `Stream.fromSchedule` (as effect/ui `subscriptions` when they depend on the model), resources (entities, boss bars, tasks, listeners) `Scope` and `acquireRelease`, settings `Config`, services `Layer`, data `Schema`, failures typed errors, and tests use `TestClock`. This package implements underneath what those need on Paper (the clock and scheduling on the server thread, scoped Bukkit resources), so a game is plain Effect code. A `Paper.*` helper is only for what Effect has no concept of, such as a Bukkit command permission, and its doc comment says why.
- Paper's own classes with their native names, never wrapped. `fromJava` and `toJava` (`src/Values.ts`) stay generic, driven by the generated `Conversions`; a missing Schema is the generator's (`apps/runtime-core/AGENTS.md`).
- Anything a game sees changes the public skill (`tools/minekube-cli/template/.agents/skills/minekube-games`) in the same change; `examples/` prove it.
