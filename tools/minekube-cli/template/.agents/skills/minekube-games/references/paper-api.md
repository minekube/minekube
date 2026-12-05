# Paper from TypeScript

Your game sees the server's public JVM through GraalJS, typed by `@minekube/paper` (generated from the Paper, Adventure, Brigadier, and JOML jars). Read the types instead of guessing: `node_modules/@minekube/paper/paper.d.ts` has every class with Paper's own names, overloads, nullability, and `@deprecated` marks.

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

## Exceptions and resources: `Jvm`

The types mark what a Java call obliges you to handle, and only `Jvm` from `@minekube/games` lets you make such a call:

- A method that declares checked exceptions (most of `java.nio.file.Files`, `BufferedReader.readLine`) takes `this: Guarded`. Calling it directly does not compile, even as a statement. `Jvm.attempt(receiver, (guarded) => guarded.method(...))` returns an `Effect` whose failure is the Java exception itself, typed from the declaration.
- A call that hands you something to close (`Files.newBufferedReader`, `Files.lines`, `new FileInputStream(...)`) returns `Resource<A>`. `Jvm.acquire(receiver, (guarded) => ...)` opens it and closes it when the Effect's Scope closes. In a game, that is at the latest when the revision stops.
- The receiver is the object, or the class from `Java.type` for static methods and constructors.

```ts
const Files = Java.type("java.nio.file.Files");
const FileAlreadyExists = Java.type("java.nio.file.FileAlreadyExistsException");

const saves = plugin.getDataFolder().toPath().resolve("saves");
yield* Jvm.attempt(Files, (files) => files.createDirectory(saves)).pipe(
  Effect.catchIf((error) => error instanceof FileAlreadyExists, () => Effect.void),
);
const reader = yield* Jvm.acquire(Files, (files) => files.newBufferedReader(saves.resolve("scores.txt")));
const first = yield* Jvm.attempt(reader, (open) => open.readLine());
```

Every other Java call stays a plain call. What it throws (`IllegalArgumentException`, `NullPointerException`) is a bug; inside an Effect it becomes a defect, which the runtime reports. Things you create in the world, such as entities, boss bars, or teams, are not `AutoCloseable`. Pair them with their removal in `Effect.acquireRelease`, so a reload does not leave them behind.

## Data for messages: generated Schemas

Messages, Models, and Command args are data. For Java values, use the generated Schemas from `@minekube/paper/schemas`:

| Java type | `Schemas[...]` | Data form |
|---|---|---|
| `java.util.UUID` | `Schemas["java.util.UUID"]` | checked UUID string, branded `java.util.UUID` |
| every enum of the scanned jars (`org.bukkit.Material`, `org.bukkit.Particle`, `org.bukkit.GameMode`, …) | `Schemas["org.bukkit.Material"]` | union of the constant names |
| every registry type that is not an enum (`org.bukkit.Sound`, `org.bukkit.block.Biome`, `org.bukkit.enchantments.Enchantment`, …) | `Schemas["org.bukkit.Sound"]` | its key, such as `minecraft:entity.player.levelup`, branded by class |

`fromJava(className, value)` from `@minekube/games` turns a Java value into its data form for a message; `toJava(className, data)` turns it back inside a Command. Registry types look their keys up in the server's registry, so convert them in `game.ts`, not in the rules. `Schemas[...].make(...)` builds checked values in tests.

If a Java type you want in a message has no Schema, report it to Minekube.

## Threads and time

- Game code runs only on the server thread. Events Paper fires on another thread (the status ping, async chat, pre-login) wait for the server thread and are skipped, with a warning, if it does not answer within a second.
- The same holds for any JS function you hand to Java: a `runTaskAsynchronously` task, a `CompletableFuture` callback, a Brigadier command. The runtime runs it on the server thread. Without a result it is queued; with one, the calling thread waits up to a second, then the call fails. So an async task is no way to move work off the tick: JS never runs in parallel.
- Where a method has overloads for several interfaces (`runTaskAsynchronously(plugin, Runnable)` and `(plugin, Consumer)`), GraalJS cannot tell which one a JS function means. Name the overload: `scheduler["runTaskAsynchronously(org.bukkit.plugin.Plugin,java.lang.Runnable)"](plugin, () => ...)`.
- `setTimeout` and `setInterval` run on server ticks (50 ms resolution). `setImmediate` and `queueMicrotask` run before control returns to Paper. Effect's `Schedule` and `Effect.sleep` use these.
- Every handler, Command start, and task the runtime calls is timed; above 10 ms the server logs `<game> <label> took N ms`, with the label's usual time and whether it was a cold first call. Keep work per tick small, and move heavy work out of the tick.

## Other globals

Available: the timers above, `performance.now()`, `console` (goes to the server log), `TextEncoder`/`TextDecoder` (UTF-8), and the JDK (for example `java.nio.file.Files` with `plugin.getDataFolder().toPath()`). Not available: `fetch`, `WebSocket`, `crypto`. If your game needs one, report it to Minekube as a missing capability.

## What the runtime adds

`Paper` (the Effect service) gives `server`, `plugin`, and `host`. `host` is the runtime's small API: `getId()`, `getRevision()`, `getPreviousState()`, `listen(...)`, `schedule(...)`, `log(...)`, `report(...)` (red in the chat of operators). `Game.event`, `Game.on`, the timers, and the recording are built on it; a game rarely needs it directly.
