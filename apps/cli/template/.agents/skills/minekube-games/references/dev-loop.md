# Dev loop

| Command | Does |
|---|---|
| `mk types` | Generates `types/paper` and `types/velocity` for the versions the stack names (read from its source, not run), from those builds' jars, without a server. Cached in `~/.minekube` per build. |
| `mk server [--accept-eula]` | Runs the local Paper dev server, on the Paper version the project names when started in its folder, on port 25569 (flat creative world, offline mode) with the Minekube runtime and the Effect UI devtools on port 4774. `--accept-eula` accepts the Minecraft EULA, and this machine remembers it (`mk eula revoke` takes it back); ask the user before passing it. |
| `mk server exec <command>` | Runs a server command on the running dev server, as its console does (over its RCON), and prints the answer: `mk server exec op Steve`, `mk server exec tp Bot 0 64 0`. |
| `mk dev` (or `bun run dev`) | Starts the dev server as `mk server` does unless one runs in this slot, and stops it when it ends (its log in `logs/latest.log`; the EULA as for `mk server`). Is `alchemy dev` on the project's stack: runs `mk types`, then builds every bundle the stack declares, installs each where its platform runs (a Paper bundle on the dev server as `<name>.js`), and builds and installs again on every save of a file a bundle imports. Always runs against the local Minekube API of its slot, which it starts with the relay unless they run. At a terminal it shows a full-screen view of the stack's resources and the log. Prints where to join; when it stops, names the newest recording someone played in. |
| `mk client [--name Bot]` | A Minecraft client without a launcher, run by `mk daemon`: it joins the dev server as an offline player, who is made an operator there. |
| `mk upgrade` (or `mk update`) | Installs the latest release of mk as the installer does (SHA256SUMS checked, Bun upgraded when the release needs a newer one), or says it is the latest already. Running the installer again does the same. A release of mk says after a command, at most once a day, when a newer one is out; never with `--output agent` or in CI, and `MINEKUBE_NO_UPDATE_CHECK=1` turns it off. |
| `mk plan`, `mk deploy`, `mk destroy` | `alchemy plan`, `deploy` and `destroy` on the stack ([deploying](deploy.md)). |
| `mk check` | Runs the project's `check` script. |

`mk` is also called `minekube`; `mk <command> --help` lists the options.

- Use one dev server per [dev slot](#ports-and-dev-slots). Before starting one, check whether its port is already listening.
- Stopping `mk dev` leaves the game installed. Reinstalling replaces it.
- `mk dev` prints one line per event with its source in front: `build`, `server` (the dev server's log), each server the stack declares by its name (`main`), `api`, `relay`, `host` and `dev`. A swap is one line, `main │ swapped in my-game 6700665a in 109 ms, 1 player stayed`; a rejected bundle is the server's error lines. A coding agent (and a pipe, or `--plain`) gets these lines, without color; a person at a terminal gets a full-screen view with the same events instead. `--logs server` (or `all`, `build`) picks which lines show. Run server commands with `mk server exec`, not through `mk dev`.
- To stop `mk dev`, send it SIGINT or SIGTERM once: it prints `Stopping… (press Ctrl-C again to force)`, the servers' own lines while they save, then `✓ <part> stopped (<s> s)` for each part and `Stopped what mk dev started.`. Wait for that last line; a second signal kills the servers before they save.
- A bundle is installed under the name its class declares (`mk init` takes it from the project folder). That name is the `<id>` in the runtime messages below.
- A mistake in `alchemy.run.ts` stops `mk dev` with Alchemy's own error, naming the resource.
- Join with a Minecraft client of the server's version at `localhost:25569`, or run `mk client`.
- What players see of the runtime, on the dev server, the dev network and the instances `mk dev` runs (development instances, `MINEKUBE_DEV=1`, which `mk server` and `mk dev` set): every player sees each swap in the action bar for about 3 s, `✔ <id> reloaded · <revision>` (`recovered` after a failure), and each failure as one red chat line with its first line, `✘ <id> failed to load: <error> (details in the terminal)`; the same failure repeated is shown once, then counted. The account `mk login` is logged in as (at the project's API) becomes an operator as it joins. On deployed and production servers only players with `minekube.dev` (operators) see them. `MINEKUBE_DEV=0 mk server` shows the dev server as production does. The full message is always in the server log.
- The servers the stack declares (`Minekube.Instance`) also run in the local dev network, as production does, and `mk dev` prints the relay's address to join them. The dev server is where you iterate; the instances are how players will reach the game.
- The servers `mk dev` runs are development instances, granted by `mk dev`'s own host only: the runtime's notices for every player, the `mk login` account as operator (in offline mode only while the relay `mk dev` started listens on this machine alone), the console `/` over RCON on loopback (Paper), and a server-list MOTD of `<project> · <branch>` (the project folder and the git branch `mk dev` started on). With the `LoginServer` binding each is also a login server of the local API: `mk dev` gives its network the role `login_server` there, and the game asks with the token its instance key signs, as a deployed one does. Nothing in the stack or the CLI sets this per instance: `mk dev` asks for it in each instance's spec (`development`), and only its host grants it, as far as it is safe on your machine. `mk daemon --host`, Minekube's hosts and every other host run the same instances as production does and log once that they ignore it, so never rely on it for game behavior.
- Paper and the Minestom runtime answer server-list pings with the `motd` of `server.properties`. A game changes what a ping shows with its own listener (Paper's `PaperServerListPingEvent`, Minestom's `ServerListPingEvent`); on Minestom the runtime sets the `motd` first.
- Spawn protection is off, on the dev server and on every managed instance alike: which blocks players may change is the game's to say (cancel the event).
- The server log is the `mk server` terminal, the `server` lines of `mk dev`, or `logs/latest.log` in the server directory (where the server `mk dev` started writes it).
- The dev server lives in `~/.minekube/server` (`MINEKUBE_HOME` moves the whole folder). Its first start downloads Java (GraalVM), Paper, Minecraft's server and the Minekube runtime matching the CLI, about 500 MB.
- The Paper and Velocity types are not a package: `mk types` (and `mk dev` first) generates them for the versions the stack names into `types/paper` and `types/velocity` and runs `bun install`; never edit them. To move to another version, change it in the stack (`Paper.spec({ version })`) or move to a newer Minekube release with `mk upgrade`, run `mk types` and `bun run check`, and restart `mk server` in the project folder; `mk dev` warns while the dev server runs another version.

## Ports and dev slots

Several dev setups can run on one machine, one per dev slot (0 to 99). Slot `N` adds `N × 100` to every port and gives the server directories of its own (`server-N` in `~/.minekube`). Choose it with `--slot N` on `mk server` and `mk dev`, or with `MINEKUBE_DEV_SLOT=N` for every `mk` command. `mk dev` points the project's `.mcp.json` at its slot's devtools.

| Port in slot 0 | Slot N | What |
|---|---|---|
| 25569 | 25569 + 100N | the dev server, where players join (`--port` on `mk server` sets another) |
| 25575 | 25575 + 100N | its RCON (`mk server exec`) |
| 4774 | 4774 + 100N | the Effect UI devtools and their MCP server |
| 4775 | 4775 + 100N | the daemon (`mk daemon`, `mk client`) |
| 4776 | 4776 + 100N | the local Minekube API |
| 4777 | 4777 + 100N | the dev server's profiler endpoint, on `127.0.0.1` only and behind a token `mk server` writes; `mk profile` reaches it through the daemon, you never call it |
| 25565 | 25565 + 100N | the local relay, where players join the servers the stack declares |
| 25577 | 25577 + 100N | the dev network's relay (`mk server --network`), in front of its proxy |

`mk server` prints its slot and ports when it starts. A command in another terminal (`mk client`, `mk server exec`) reaches slot `N` with `--slot N` where it has the flag, else `MINEKUBE_DEV_SLOT=N`.

## Runtime messages

| Message | Meaning | What to do |
|---|---|---|
| `Installed <id> (<revision>)`, `Reloaded <id> (<revision>)` | The bundle loaded and started. The revision is the first 8 hex digits of the bundle's SHA-256. | Play it. |
| `<id>: bundle rejected, keeping the previous revision. <error>` | Evaluating the bundle failed: a top-level error, a missing global, a bad Java call at module level. The old revision keeps running. | Fix the error. A missing Web global is a missing capability (see `paper-api.md`). |
| `<id>: evaluating revision <revision> took longer than 60 s, stopped` | The bundle's top-level code did not return within a minute, often a loop that never ends. Its revision is rejected (the line after it), and a later one loads as usual. | Find the loop or wait at module level; top-level code only defines the game. |
| `<id>: start failed. <error>` | The bundle loaded but starting the game threw. | Read the error; it is usually the game's own code. |
| `<path> failed in <phase>: <cause>` (red, in chat) | A component failed in `update`, a Command, a Subscription, or `init`. It is in the recording as `Failed` too. | Look it up in the devtools with `get_chain`. |
| `<id>: the game failed and started over from init (restart <n>)` | The line above it says what failed. The game runs again with a fresh Model. | Fix the bug; the recording shows the entries before the failure. |
| `<id>: the game failed more than 3 times in a minute and stays off until its next revision` | The game fails right away, often in `init`. | Fix it and save; the next revision starts it. |
| `[<id>] <label> took N ms on the <thread> (...)` | A handler or task held the thread the game runs on longer than the platform's budget, named as the platform names it, with the budget by what it holds up: on Paper the server's `main thread`, 10 ms, so the tick waited; on Minestom and Velocity the runtime's own `bundle thread`, 50 ms (a tick), so the game's other calls waited, on Minestom also the events Minestom waits for (a player's join among them) and chunk generators, while the server ticks on; in a client the `render thread`, 10 ms, so frames waited. Within 10 s of one logged, two more of a label are logged, then only one longer than all before; the line below counts the rest. The parentheses say what explains it: `first call in this revision, cold`; `usually M ms`, the label's median, so a call far above it is a one-off (a code path running for the first time, a hiccup); `K ms of it on the CPU`, the thread's own time, the rest it waited (for a lock, for I/O, or for a CPU on a busy or throttled machine); the garbage collection pauses inside it; and `revision N s old` while a new revision's code still runs cold. Where the machine's thread CPU clock is too coarse to mean anything (gVisor), the line says `CPU not measured`, and the runtime says so once. The line ends with `mk profile run shows where the time goes`. | A first call or a one-off early in a revision: repeat it. A call near its usual time is slow work: measure it with `mk profile run` ([measuring](#measuring-where-the-time-goes)), then split it or move it out of the thread. A call far over its time on the CPU waited: look at the machine or what the call blocks on, not at the code. |
| `[<id>] <label> took over B ms N more times in the 10 s after it was reported, at most M ms` | The repeats of a slow call the line above did not log one by one, with the longest. Work sliced on purpose, as a large render, keeps each slice under the budget and logs none. | Many: the label is slow every time, as above. On a busy or throttled machine the slices of sliced work run over the budget too: compare their time on the CPU. |
| `[<id>] <label> from <thread> has waited N ms for the bundle thread, at <frames>` | On Minestom, a call from one of its threads (an event Minestom waits for, as a join, or a chunk generator) has waited 5 s for the bundle thread, which is busy. It still runs once the thread gets to it. | The frames show where the bundle thread is: the slow code to split or move off the thread. |
| `[<id>] <label> from <thread> skipped...` | On Minestom, a call from one of its threads never ran: the bundle thread made no progress for about a second (stuck in one task, perhaps waiting for this very caller), did not start the call in 30 s, or is still in the task that held an earlier call that long. | The frames show where the bundle thread is: a `join` or a lock there may wait for the caller; a long loop needs splitting. |

## Measuring where the time goes

Measure before you change code for speed; the slow-call warning says a call was slow, a profile says where. Profile when the warning shows, when a handler, a tick or a render feels slow, and before you deploy something heavy (many entities, a big world, a loop over players).

```sh
mk profile run                # 15 seconds, the dev server of this slot
mk profile run --seconds 40   # longer, for a slow reload or a minigame round
```

Start it, then do what is slow (join, run the command, save a file so the bundle reloads, wait for the tick); it prints the functions the JS spent most of its samples in. `mk profile` measures the dev server of the slot, through the slot's daemon (`mk daemon`; `mk dev` starts it for `p`), so a daemon must run for the same slot. In `mk dev` that is the first server of the stack it started, which holds the slot's profiler endpoint until it stops; the `p` key profiles it. With `mk server`, it is that server.

The result goes to `.minekube/profiles/<id>` in the project:

- `js.mapped.cpuprofile` is the JS sampler's profile with your TypeScript names, files and lines (the build's hidden source map, only for the revision the profile was made of; a profile of an older revision keeps the bundle's own names and says so). Open it in Chrome DevTools (Performance, Load profile) or on speedscope.app. A function with many self samples is where the time is; a wide caller with small callees is a loop calling them often.
- `recording.jfr` is the JVM's recording: open it in JDK Mission Control or IntelliJ, or read it with `jfr summary recording.jfr` and `jfr print --events minekube.BundleCall recording.jfr`. It holds the garbage collection pauses (`jdk.GarbageCollection`), the JIT compilations (`jdk.Compilation`), the threads, and the Minekube events: `minekube.BundleCall` for every call over 1 ms (bundle, revision, label, whether it was cold, the GC time inside it, its CPU time where the clock allows) and `minekube.BundleCallStats` once a second.
- `bundles.json` names the revision of each bundle the profile covers.

Reading it:

- **Interpreted or compiled.** GraalJS runs a function interpreted first and compiles it after it ran enough; the first seconds of a new revision are slow by design and the profile of those seconds shows startup, not your steady state. Profile again once the code has warmed up (play for ten seconds before `mk profile run`), unless a cold start is what you measure. A profile in which the JIT (`jdk.Compilation`) or GC dominates says the JVM is busy, not your function.
- **GC.** Many `jdk.GarbageCollection` events or long pauses mean the game allocates a lot on the thread: reuse values, build a collection once instead of per call, avoid converting big Java collections to arrays in a loop.
- **A Java call is a leaf.** A function that spends its time in a Paper or Minestom method shows that method as the cost: the fix is calling it less (cache a value that does not change, batch, move the loop into the rules as a pure function over a snapshot), not rewriting the JS around it.

What to change in the typical cases: a loop over every player or entity per tick becomes work done when something changes (an event, a `Schedule` that fires rarely); a lookup repeated in a loop moves out of it; work that must block moves off the bundle thread through an Effect fiber and returns its result as a message; a big first call is a cold path to warm up or split across ticks. Then measure again: a change that does not move the profile did not help.

`mk profile start` and `mk profile stop` bracket a longer session yourself; `mk profile snapshot` saves the last minutes of a server that runs with the ring (`mk server --profile`, or `profile: { ring: true }` in `minekube({...})`), so a slowness that happened a minute ago is still there to look at. `profile: { sourcemap: false }` leaves the maps out of the build (the bundle and its revision are the same either way). The sampler recompiles the code that runs: the server is slower for a minute after it starts, so profile on the dev server, never as a measure of production speed. The profiler endpoint is a dev tool: its token is in a file whose path is in the environment of the server process, which the bundles can read, so it exists only on the dev server `mk server` starts, never on a deployed one. A profile that spans a reload has frames of both revisions: only the revision the project's last build is of is mapped to your TypeScript, the older frames keep the bundle's own names and `mk profile` says which revision they are of.

## When the types are wrong

A missing event or class, or wrong nullability, is a bug in the generated types. Report it with the class name and the Paper version the stack names instead of casting around it.
