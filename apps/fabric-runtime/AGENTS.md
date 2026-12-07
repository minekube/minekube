# Fabric client runtime

- The client-side twin of `apps/paper-runtime`: a Fabric mod that hosts JS bundles from `minekube/bundles` in the game directory, on the client thread, hot-reloaded, through `apps/runtime-core`. Mechanism only: bundles call the client's own API (`Minecraft.getInstance()`, unobfuscated since 26.1). Never add Kotlin for a bot action, a screen, or a test step.
- `ClientHost` is the whole API next to the client's: the client, tick-based `schedule`, `onSectionsChanged` (sections the client marks to draw again, at the end of each tick, from one mixin on `LevelExtractor`), `log`, `report`. Adding to it needs a reason that holds for every bundle.
- Client bundles mount with `@minekube/client` and record to `minekube/recordings/<bundle>` in the game directory, as games do on a server; `mk dev` installs a project's `client` bundles into the daemon's clients.
- Logs go through Minecraft's own (SLF4J) into `logs/latest.log`, where tests read them.
- `generateTypes` writes `packages/minecraft-types` from the client jar, Brigadier and JOML with the shared generator in `apps/runtime-core/src/typegen`. Generated, never committed (`bun run types`). Only Gradle generates them: the client runtime writes no types on a player's machine, since no template part has a client bundle.
- `src/launch` is `minekube-client-launch.jar` (`launchJar`): one Java class, `Launch`, that `mk client --account` starts a client with, reading the account's token from standard input so the command line never holds it. Java, as it runs before Fabric loads Kotlin; nothing else belongs in it.
- Versions are pinned once in `gradle.properties`; `mk client` reads them. GraalJS, Kotlin, and the Fabric API lifecycle module are nested in the mod jar.
