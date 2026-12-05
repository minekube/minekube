# Minekube Games

Use the [`minekube-monorepo` skill](.agents/skills/minekube-monorepo/SKILL.md) for any work here: map, commands, how to change and verify each part. It links the public [`minekube-games` skill](tools/minekube-cli/template/.agents/skills/minekube-games/SKILL.md) that `mk init` ships to game developers. Read [the runtime decision](docs/runtime.md) for why, and [the Games vision](docs/minekube-games.md) for product direction.

## Rules that do not change

- **No feature code on the JVM.** `apps/paper-runtime` and `apps/velocity-runtime` are mechanism only: host JS, load and swap bundles, own listeners and tasks, keep JS on the server thread. If a game feature seems to need Kotlin or Java, stop and report the runtime gap; close it generically for every game. Never add a listener, data class, action, command, or plugin for one feature.
- **The platform's API is the contract.** Games call Paper objects, network bundles Velocity objects, client bundles Minecraft client objects, directly through the types generated from their jars (`packages/paper`, `packages/velocity`, `packages/minecraft`). Keep native names. No renaming, projection, or cross-backend layer.
- **Java obligations are types.** Calls that declare checked exceptions or hand over a resource only compile through `Jvm.attempt` / `Jvm.acquire`, which make them Effects with typed failures and scoped release. Extend the generator's marking, never wrap a Java API by hand.
- **Generated, not handwritten.** Types and Effect Schemas for Paper values (`java.util.UUID`, enums, registry types) come from the generator (`@minekube/paper`, `@minekube/minecraft`), which emits data only. Generic code that reads it (`fromJava`, `toJava`) lives in the SDK. If a game needs a Schema for a Java type that is missing, extend the generator, never write it by hand in a game or the SDK. Never edit generated files.
- **Games are Effect UI.** Rules live in a host-free `logic` component (no `Java.type`), the server half finishes it with `Minecraft.component(logic)`, `Game.event` subscriptions and Command layers that call Paper. Everything is scoped to the revision, so a reload releases it. Use Bun, TypeScript, and the official `effect` and `effect/ui`.
- **No assertions the checker cannot follow.** No `as unknown as`, `as never`, `as any` or `!`: give values real types, decode with Effect Schema, or narrow (`instanceof` a `Java.type` class, a type guard that checks). Where one is unavoidable, a one-line comment says why. `bun run check` runs Effect's strict lint preset, as every project from `mk init` does; disable one of its rules only on the line that needs it, with a one-line reason.
- **Generated, not committed.** The platform types (`packages/paper`, `packages/velocity`, `packages/minecraft` but their `package.json`) carry names from code we don't own: `bun run types` generates them, the runtimes write them on each user's server, and no package ships them.
- **One dev server, hot reload.** `mk server` runs the only local server in `.dev/server`; `mk dev examples/<game>` installs on save. Never start a second server; the one exception is the dev network (`mk server --network`, Velocity with `lobby` and `arena` in `.dev/network`), for network bundles. Restart only for a runtime JAR or `server.properties` change, and say so first.
- **Delete superseded code.** Nothing is released. No `Legacy`, `Compat`, or alias layers.
- When the user corrects a principle, add it here or to the nearest `AGENTS.md` in the same change. When game-facing behavior changes, update the public skill in the same change.

## Verify

`bun run check` and `bun run test` before handing off (after `mise exec -- bun run types` in a fresh clone); `bun run test:e2e` on the dev server when the runtime or SDK changed; `bun run test:release`, with the dev server stopped, when the CLI, the template or the distribution changed. Details in the `minekube-monorepo` skill.
