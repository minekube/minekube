# Fabric client runtime

- The client-side twin of `apps/paper-runtime`: a Fabric mod that hosts JS bundles from `minekube/bundles` in the game directory, on the client thread, hot-reloaded, through `apps/runtime-core`. Mechanism only: bundles call the client's own API (`Minecraft.getInstance()`, unobfuscated since 26.1). Never add Kotlin for a bot action, a screen, or a test step.
- `ClientHost` is the whole API next to the client's: the client, tick-based `schedule`, `log`, `report`. Adding to it needs a reason that holds for every bundle.
- Versions are pinned once in `gradle.properties`; `mk client` reads them. GraalJS, Kotlin, and the Fabric API lifecycle module are nested in the mod jar.
