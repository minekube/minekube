---
name: minekube-games
description: Build or change a Minekube game: Minecraft rules, events, menus, timers, or world changes written in Effect UI against the server's own API. Use when editing a game's sources, its tests or recordings, or debugging it on a server.
---

# Build a Minekube game

1. **Rules first, without the server.** Write the game as `Component.define(...).logic(...)`: Model, messages, `update`, and Commands as declarations. This module imports no Java, so `Story` and `Story.explore` test it in Bun.
2. **Then the server half.** `Minecraft.component(logic).make({ subscriptions })` turns Paper events into messages with `Game.event("org.bukkit.event.…Event", …)`; each Command's layer calls Paper directly. `Java.type("…")` and the events are typed from the server's jars, with Paper's own names and nullability.
3. **Data from the generator.** Messages carry data. Use `Schemas["java.util.UUID"]` and the enum schemas from `@minekube/paper/schemas`, with `fromJava` / `toJava` at the edge. Never hand-write a Schema for a Paper type.
4. **Test on the running server.** `mk dev` reinstalls on every save without a restart. Every revision records its message log; read it live in the Effect UI devtools (`http://127.0.0.1:4774`, or MCP). Keep a recording that shows the behavior in `recordings/` so the tests replay it with `Story.fromLog`.
5. **Report gaps, don't work around them.** If something cannot be done through the server's API from TypeScript, name the missing runtime capability instead of adding plugin code.
