# Paper from TypeScript

Games see the server's public JVM through GraalJS, typed by `@minekube/paper` (generated from the Paper, Adventure, Brigadier, and JOML jars). Read the types instead of guessing: `packages/paper/paper.d.ts` has every class with Paper's own names, overloads, nullability, and `@deprecated` marks.

## Classes

- `Java.type("org.bukkit.Material")` returns the class: static fields and methods, enum constants, and `new` for constructors. Nested classes use `$`: `Java.type("org.bukkit.Particle$DustOptions")`. The name is checked against `JavaClasses`.
- Instances are typed by namespace: `org.bukkit.entity.Player`, `org.bukkit.World`. Use these in signatures.
- `value instanceof Sign` narrows, with `Sign = Java.type("org.bukkit.block.Sign")`.
- Getters are methods: `player.getName()`, never `player.name`. The same holds for the runtime's `GameHost` (`host.getServer()`).
- Compare enum constants with `===` (`event.getAction() === Action.RIGHT_CLICK_BLOCK`).
- Parameter names come out as `arg0`, `arg1` when the API jar has none. The JDK classes have real names.

## Values crossing the boundary

- **Null:** methods annotated `@Nullable` return `T | null`. Check for `null`, not `undefined`.
- **Numbers:** a JS number goes into `int`, `long`, and `double` parameters when the value fits; `1.5` into an `int` throws. The runtime also converts numbers to `float`, so `new DustOptions(color, 1.4)` works.
- **Strings:** JS strings pass as `String` and `CharSequence`.
- **Functions:** a JS function passes where Java expects a functional interface (`Consumer`, `Runnable`, `Predicate`).
- **Collections:** a `java.util.List` indexes like an array (`list[0]`, `list.length`) and iterates with `for…of`. `Java.from(collection)` copies into a JS array; `Java.to(array, "java.lang.String[]")` copies out.
- **Varargs:** pass the values one by one.
- **Subclassing:** `Java.extend` creates a class implementing or extending Java types. It is untested in games so far.

## Data for messages: generated Schemas

Messages, Models, and Command args are data. For Java values, use the generated Schemas from `@minekube/paper/schemas`:

| Java type | `Schemas[...]` | Data form |
|---|---|---|
| `java.util.UUID` | `Schemas["java.util.UUID"]` | checked UUID string, branded `java.util.UUID` |
| every enum of the scanned jars (`org.bukkit.Material`, `org.bukkit.event.block.Action`, `org.bukkit.GameMode`, …) | `Schemas["org.bukkit.Material"]` | union of the constant names |

`fromJava(className, value)` turns a Java value into its data form for a message; `toJava(className, data)` turns it back inside a Command. `Schemas[...].make(...)` builds checked values in tests.

Registry types that stopped being enums (`Sound`, `Particle`, `Biome`) have no Schema yet. Their data form would be their `NamespacedKey`; add it to the generator (`apps/paper-runtime/src/typegen`), not to a game.

## Threads and time

- Game code runs only on the server thread. Events Paper fires on another thread (the status ping, async chat, pre-login) wait for the server thread and are skipped, with a warning, if it does not answer within a second.
- `setTimeout` and `setInterval` run on server ticks (50 ms resolution). `setImmediate` and `queueMicrotask` run before control returns to Paper. Effect's `Schedule` and `Effect.sleep` use these.
- Every handler, Command start, and task the runtime calls is timed; above 10 ms the server logs `<game> <label> took N ms`. Keep work per tick small, and move heavy work out of the tick.

## Other globals

Available: the timers above, `performance.now()`, `console` (goes to the server log), `TextEncoder`/`TextDecoder` (UTF-8), and the JDK (for example `java.nio.file.Files` with `plugin.getDataFolder().toPath()`). Not available: `fetch`, `WebSocket`, `crypto`. If a game needs one, that is a runtime gap: add it for every game in `@minekube/games/prelude`, backed by the JDK.

## What the runtime adds

`Paper` (the Effect service) gives `server`, `plugin`, and `host`. `host` is the runtime's small API: `getId()`, `getRevision()`, `getPreviousState()`, `listen(...)`, `schedule(...)`, `log(...)`, `report(...)` (red in the chat of operators). `Game.event`, `Game.on`, the timers, and the recording are built on it; a game rarely needs it directly.
