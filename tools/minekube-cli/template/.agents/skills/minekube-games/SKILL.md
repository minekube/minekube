---
name: minekube-games
description: Work on a Minekube game project when adding or changing Minecraft rules, menus, match state, server capabilities, or a game revision. Use the actual target contract and verify changes in the live game.
---

# Build a Minekube game

1. **Check the target.** Read the generated Effect schemas for the server this game runs on. Use `minekube contract --help` to refresh them from its OpenAPI or installed adapter. Use the backend's native names and data. An event in discovery is a candidate; subscribe only to events enabled in the target contract. Regenerate the contract when capabilities change.
2. **Model decisions in Effect.** For menus and match phases, use the official `effect/ui` package and its `Component.logic` model and messages. Compose game exports with normal TypeScript imports; put multiple games in one package or split reusable code when it helps. Keep transitions deterministic and test them with `Story` when that fits. Put network calls, timers, storage, and world actions behind Effect services or commands so tests and replay can inspect decisions without executing those actions again. The server owns the world and physics.
3. **Choose execution by timing.** Use a synchronous local bundle when Paper needs the answer before returning from an event. Run browser rendering and other asynchronous work outside the tick. Keep state, subscriptions, and resources scoped to this game's installation or match so changes do not affect other games on the server.
4. **Verify on the existing server.** Run the project's check, then exercise the changed interaction on the target. Activate game-only changes on the running server and verify the resulting behavior on the same connection. If a capability is missing, name the exact event, field, or action needed and distinguish it from a gameplay change.
