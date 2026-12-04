# Testing, recording, inspecting

| Level | Tool | Proves | Needs |
|---|---|---|---|
| Rules | `Story`, `Story.explore` | what each message does to the Model and which Commands it issues, in every order up to a depth | Bun |
| Recorded sessions | `Story.fromLog` over `recordings/*.ndjson` | a real session on the server still follows today's rules | Bun |
| Runtime | `apps/paper-runtime/test/runtime.e2e.ts` (Minekube repo) | what the runtime promises every game | the dev server |
| Player's view | Craftless (planned, see `docs/craftless.md` in the Minekube repo) | what a player sees and does | a client |

## Stories

```ts
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

// `init` issues PlaceSign; acknowledge it before the first message.
const started = () => Story.start(Launcher, {}).expectExact(PlaceSign.make()).resolve(PlaceSign, Component.noop);

test("counts launches per player", () => {
  const story = started()
    .send(LauncherMessage.ClickedSign(alex))
    .expectExact(Launch.make({ player: alex.player, count: 1 }))
    .resolve(Launch, Component.noop)
    .send(LauncherMessage.ClickedSign(alex))
    .expectExact(Launch.make({ player: alex.player, count: 2 }))
    .resolve(Launch, Component.noop);
  expect(story.model.launches).toEqual({ [alex.player]: 2 });
});
```

- Every step throws while an earlier Command is unresolved: a Story is the full account of what the component did. Resolve a silent Command with `Component.noop`, one with `success` with the message it would return.
- `Story.start` has no end check; `Story.make` (scoped) also fails on anything left pending when the test ends.
- `Story.explore(component, props, { messages, transition, invariant, depth })` tries every order of the given messages. Silent Commands settle by themselves. Use `transition: ({ before, after, message }) => …` to state a rule for every step.
- Build checked ids with `Schemas["java.util.UUID"].make("…")`.

## Recordings and replays

Every revision writes its message log to `plugins/MinekubeGames/recordings/<game>/<start>-<revision>.ndjson` on the server: a Wire `Hello`, then one frame per entry, encoded through the component's Schemas.

```ts
import { decodeRecording } from "@minekube/games/testing";

const frames = await Effect.runPromise(decodeRecording(await Bun.file(path).text()));
const replay = Story.fromLog(Launcher, frames);
expect(replay.divergence).toBeUndefined();
expect(replay.replayed).toBeGreaterThan(0);
```

- Keep a recording that shows the behavior in the game's `recordings/` folder; the game's test replays every file there. Pick one with `Update` entries: a revision nobody played only has `Mounted`.
- A divergence names the first message whose `update` produced another Model or other Commands. If the rule change was intended, record a new session and replace the file. Never edit a recording by hand.
- A divergence on an unchanged rule means `update` read something outside its arguments (the clock, a random number, a global). Move it into a Command or the message.

## Devtools and MCP

`mk server` runs the Effect UI devtools and streams every recording the server writes as a session.

- Browser: `http://127.0.0.1:4774` shows the newest session live, read-only: timeline, cause chains, Model diffs.
- Agents: the `effect-ui` MCP server at `http://127.0.0.1:4774/mcp`, configured in the repo's `.mcp.json`. Start with `list_sessions`, then `list_instances` and `list_entries`. `get_chain` explains why something happened, `get_state` and `diff_state` show the Model at any entry, `count_entries` summarizes. `dispatch` is off: the devtools observe, they do not play.

## Runtime tests

`bun run test:e2e` in the Minekube repo installs a probe game on the running dev server and checks, over RCON and the status ping, with no client: installing without a restart, a new revision replacing the old one's listeners, a broken bundle being rejected while the running revision stays, events from other threads arriving on the server thread, uninstalling, and number-to-`float` conversion. When you change the runtime, add the guarantee you rely on there.
