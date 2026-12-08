# Proxy bundles

A proxy bundle is the proxy's behavior: where players land, `/lobby`, what happens when a server kicks them, routing between servers. It is TypeScript and Effect UI in `proxy/`, running inside Velocity, built like a game: rules without the proxy in `proxy/<Name>.ts`, the proxy half in `proxy/velocity.ts`, Stories and replays in `proxy/<Name>.test.ts`. `mk init --proxy` creates one (`--game --proxy` for both halves in one project); `mk add proxy` adds one to a game project.

## The dev network

| Command | Does |
|---|---|
| `mk server --network [--accept-eula]` | Runs a Minekube relay on port 25577 and, behind it, Velocity in the foreground (offline mode, modern forwarding) in front of two Paper servers, `lobby` (RCON 25590) and `arena` (RCON 25591), all listening on 127.0.0.1 only and reachable through the relay. Velocity finds the servers by their labels (`stage=lobby`, `game=arena`). Players enter through the proxy only. The Effect UI devtools run on 4774. Stopping Velocity (`end`, Ctrl-C) stops the Paper servers. |
| `mk dev .` | Builds the project's `velocity` bundle (`proxy/velocity.ts` from `mk init`) into the proxy's `plugins/minekube/bundles/<name>.js`, `<name>` as `vite.config.ts` names it, and reinstalls it on every save; a `paper` bundle goes to the dev server (25569) when the project has one. |

- It runs beside `mk server`, on its own ports. Check whether 25577 is listening before starting one.
- Join at `localhost:25577` with a client of the servers' version. You land on `lobby`; Velocity's `/server arena` moves you.
- Saving swaps the bundle within a fraction of a second while everyone stays connected. Players see `✔ <id> reloaded · <revision>` in the action bar; the dev network is a development instance, so every player sees it. The messages are those of [the dev loop](dev-loop.md), from the proxy's log.
- Recordings land in the proxy's `plugins/minekube/recordings/<bundle>/`. Copy one into `recordings/proxy/` to have `bun test` replay it.

## The proxy half

`Velocity.component(logic).make({ subscriptions, view })` mounts the rules on the proxy, as `Paper.component` does on a server; `Velocity.mount(...)` and `Velocity.make(...)` make it the bundle. Each Command is a layer that calls Velocity's API through the `VelocityServer` service: `{ proxy, plugin, host }`. Classes are typed from the dev proxy's Velocity API (`@minekube/velocity-types`, which the proxy writes when it starts and `mk dev .` copies into `types/velocity`), values such as UUIDs through `@minekube/velocity-types/schemas`. As in a game, `Java.type` is a top-level `const` with a string literal (`const Player = Java.type("com.velocitypowered.api.proxy.Player")`), one lookup when the bundle loads; types such as `com.velocitypowered.api.proxy.Player` need none, and package chains are never values. Lint enforces both (see `paper-api.md`, Classes).

- `Velocity.command(name, (context) => message, { aliases })` registers `/<name>` while the subscription lives. `context.getSource()` is the player or the console; return `undefined` to ignore a run. The command is gone when the revision stops.
- `Velocity.event(eventClass, (event) => message, { result, order })` turns a Velocity event into a message. Velocity waits while `toMessage` runs and the message is handled, so `result: (event, velocity) => ...` can decide the event: it returns what the event's `setResult` takes (for `KickedFromServerEvent`, `RedirectPlayer.create(server, Component.empty())` sends the player there; an empty component, because your own `Tell` explains it). It runs only when `toMessage` returned a message.
- `Velocity.on(eventClass, handler)`, `Velocity.register(meta, command)` (any command kind) and `Velocity.channel(identifier)` are the Effect forms for code outside a component; all end with the revision.
- `Velocity.future(completableFuture)` waits for a future Velocity completes on its own threads, such as `player.createConnectionRequest(server).connect()`. Its failure is the Java exception.

## Threads

Velocity has no main thread; the runtime gives bundles one, `Minekube Bundles`. Your handlers, commands and the JS functions you hand to Velocity (a `buildTask` runnable, a `thenAccept` callback, a Brigadier node) all run there. Without a result they are queued, and so are those whose result is a future (`CompletionStage`); with any other result, Velocity's thread waits up to a second. JS never runs in parallel, so keep handlers short.

Where a method has overloads for several interfaces, such as `Scheduler.buildTask(plugin, Runnable)` and `(plugin, Consumer)`, name the overload: `scheduler["buildTask(java.lang.Object,java.lang.Runnable)"](plugin, () => ...)`.

## Rules

- **Velocity's API as it is**, like Paper's in a game. No wrappers.
- **No plugin code.** A proxy feature is a bundle; if Velocity's API cannot do it from TypeScript, report the missing capability.
- The rules module imports no Java; `proxy/velocity.ts` is the only file that touches Velocity.
