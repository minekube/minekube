# Paper runtime

- The Minekube plugin on Paper (`Minekube`, data folder `plugins/Minekube`) hosts game bundles (Minekube Games) and the connector (Minekube Connect), and nothing else. Allowed here: bundle loading and swapping, the connector's injection, ownership and release of registrations, threading, host access policy, and conversions GraalJS lacks for every game (such as JS numbers to `float`). Not allowed: anything named after an event, entity, menu, command, world feature, or game.
- `PaperHost` is the whole API next to Paper's own. Adding to it needs a reason that holds for every game; prefer the game calling Paper directly.
- Compiles against the oldest supported Paper API (Java 21) so one jar runs on Paper 1.21 and newer. Never raise that floor for a convenience.
- JS runs only on the server thread. Asynchronous events wait for the server thread; JS functions Paper calls from other threads (async tasks, future callbacks) are brought onto it by runtime-core's `Callbacks`.
- `generateTypes` writes `packages/paper-types/paper.d.ts` (types) and `schemas.ts` (Effect Schemas for value types) from the Paper API jars. At start the runtime writes the same for the server it runs on into `plugins/Minekube/types` (`PlatformTypes`, from the API jars on the server's class path), which `mk dev` copies into a project. Never edit or commit the output; change the generator.
- Every guarantee the runtime gives games has a case in `test/runtime.e2e.ts`.
