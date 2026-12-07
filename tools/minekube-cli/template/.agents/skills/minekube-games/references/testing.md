# Testing, recording, inspecting

| Level | Tool | Proves | Needs |
|---|---|---|---|
| Rules | `story`, `Story.explore` | what each message does to the Model and which Commands it issues, in every order up to a depth | Bun |
| Recorded sessions | `Story.fromLog` over `recordings/*.ndjson` | a real session on the server still follows today's rules | Bun |
| Play | `mk dev .` and the devtools | the game on a real server, with you or a player in it | the dev server and a Minecraft client |

## Stories

```ts
import { story } from "@minekube/paper/testing";
import { Component } from "effect/ui";
import type { Story } from "effect/ui/testing";

// `init` issues PlaceSign; acknowledge it before the first message.
const started = (s: Story.Steps<typeof Launcher>) => s.expectExact(PlaceSign.make()).resolve(PlaceSign, Component.noop);

test("counts launches per player", () => {
  const end = story(Launcher, (s) =>
    started(s)
      .send(LauncherMessage.ClickedSign(alex))
      .expectExact(Launch.make({ player: alex.player, count: 1 }))
      .resolve(Launch, Component.noop)
      .send(LauncherMessage.ClickedSign(alex))
      .expectExact(Launch.make({ player: alex.player, count: 2 }))
      .resolve(Launch, Component.noop));
  expect(end.model.launches).toEqual({ [alex.player]: 2 });
});

test("a player at the limit is not launched again", () => {
  // Start from any Model instead of what init returns; init's Commands are skipped then.
  story(Launcher, { model: { launches: { [alex.player]: MAX_LAUNCHES } } }, (s) =>
    s.send(LauncherMessage.ClickedSign(alex)).expectNone());
});
```

- `story(component, steps)` (from `@minekube/paper/testing`, also in `@minekube/velocity/testing` and `@minekube/minestom/testing`) runs the steps, then the end check: a Command still pending, such as one the last message issued, fails the test. So every Command the rules issue is expected and resolved, the last one too: an extra broadcast or announcement cannot slip through. It returns the last record (`.model`).
- `story(component, { model, props }, steps)` starts from that Model, typed by the component, instead of `init`'s. Props are required only when the component has some.
- Every step throws while an earlier Command is unresolved. Resolve a silent Command with `Component.noop`, one with `success` with the message it would return.
- Don't use `Story.start`: it has no end check (`bun run check` refuses it).
- `Story.explore(component, props, { messages, transition, invariant, depth })` tries every order of the given messages, from `init`. Silent Commands settle by themselves. Use `transition: ({ before, after, message }) => …` to state a rule for every step. It cannot start from another Model; reach that state with messages, or test it with `story` and `{ model }`.
- Build checked ids with `PlayerId.make("…")` (`Schemas["java.util.UUID"]`).
- Test the rules' pure functions (areas, thresholds) directly, at their edges.

### Timers in Stories

A Story never runs a Subscription's Stream, so it needs no clock. `s.subscriptions` lists the keys the Model asks for, and `s.subscription(key, message)` delivers a message from that Subscription, and throws when the Model does not ask for it. So a test shows both when a timer runs and what each tick does ([timers](game-structure.md#timers-and-countdowns)):

```ts
story(Countdown, { model: { remaining: 2 } }, (s) =>
  s.subscription("countdown", CountdownMessage.Ticked())
    .expectExact(Announce.make({ text: "1" }))
    .resolve(Announce, Component.noop)
    .subscription("countdown", CountdownMessage.Ticked())
    .expectExact(Announce.make({ text: "Go!" }))
    .resolve(Announce, Component.noop)
    // At 0 the Model asks for no timer.
    .check(() => expect(s.subscriptions).toEqual([])));
```

Code that waits in an Effect (a Command with `Effect.sleep`, a `Schedule`) is tested with Effect's `TestClock` from `effect/testing`: provide `TestClock.layer()` and move time with `TestClock.adjust("10 seconds")`.

## Recordings and replays

Every revision writes its message log to `plugins/Minekube/recordings/<game>/<start>-<revision>.ndjson` on the server: a Wire `Hello`, then one frame per entry, encoded through the component's Schemas. The server keeps the newest 50 per game. Each entry also carries `tick`, the world's game time when it happened. Clients see the same game time, so a client bundle's recording lines up with the server's tick for tick; Wire decoders ignore the field. When a recording cannot be written, such as on a full disk, the game runs on and the server log says `recording stopped`; the recording tries again every second and, once it can write, adds what it held meanwhile to the same file and logs `recording resumed`. The file keeps only whole lines. Past about 8 million characters of held entries it drops the oldest and logs `recording lost its <n> oldest unwritten entries`; a game that stops before the recording can write logs `recording ended without its last <n> entries`.

```ts
import { decodeRecording } from "@minekube/paper/testing";

test(path, () =>
  Effect.runPromise(Effect.gen(function* () {
    const log = yield* Effect.promise(() => Bun.file(path).text());
    const frames = yield* decodeRecording(log);
    const replay = Story.fromLog(Launcher, frames);
    expect(replay.divergence).toBeUndefined();
    expect(replay.replayed).toBeGreaterThan(0);
  })));
```

- Tests are Effects too: no `async` or `await` (`bun run check` refuses them). A test returns `Effect.runPromise(Effect.gen(...))`, and a promise API is reached through `Effect.promise` or `Effect.tryPromise`.

- A recording holds one instance per start of the game: `/Minekube/<Name>[0]`, and `[1]` after a restart. `Story.fromLog` replays the first; pass `{ path }` for another.
- Keep a recording that shows the behavior in `recordings/`, and replay every file there in a test. Pick one with `Update` entries: a revision nobody played only has `Mounted`, and `expect(replay.replayed).toBeGreaterThan(0)` fails on it. When `mk dev` stops, it names the newest recording someone played. With no recording yet, the project's test is a `test.todo`.
- A divergence names the first message whose `update` produced another Model or other Commands. If the rule change was intended, record a new session and replace the file. Never edit a recording by hand.
- A divergence on an unchanged rule means `update` read something outside its arguments (the clock, a random number, a global). Move it into a Command or the message.

## Devtools and MCP

`mk server` runs the Effect UI devtools and streams every recording the server writes as a session.

- Browser: `http://127.0.0.1:4774` shows the newest session live, read-only: timeline, cause chains, Model diffs.
- Agents: the `effect-ui` MCP server at `http://127.0.0.1:4774/mcp`, configured in the project's `.mcp.json`. Start with `list_sessions`, then `list_instances` and `list_entries`. `get_chain` explains why something happened, `get_state` and `diff_state` show the Model at any entry, `count_entries` summarizes. `dispatch` is off: the devtools observe, they do not play.

