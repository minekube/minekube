---
name: minekube-games
description: Build or change a Minekube game: Minecraft rules, events, menus, timers, or world changes written in Effect against the server's own API. Use when editing a game's src/game.ts or debugging it on a server.
---

# Build a Minekube game

1. **Use the server's API directly.** `Java.type("org.bukkit.…")` and `Game.on("org.bukkit.event.…Event", …)` are typed from the server's jars, with Paper's own names and nullability. Read the types instead of guessing. There is no adapter layer to extend.
2. **Write Effect.** `Game.make` runs your program once per revision; everything acquired in its Scope (listeners, forked fibers, commands) is released when the game reloads or uninstalls. Handlers from `Game.on` run synchronously inside the event, so they can cancel or change it; fork longer work with `Effect.forkScoped`.
3. **Test on the running server.** `mk dev` reinstalls on every save; the server swaps the game without a restart. Check the change in game on the same connection.
4. **Report gaps, don't work around them.** If something cannot be done through the server's API from TypeScript, name the missing runtime capability (for example a conversion or a thread rule) instead of adding plugin code.
