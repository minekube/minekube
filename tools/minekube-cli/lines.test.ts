/**
 * `mk dev` as lines: each event with its source in front, which sources each `l` filter shows, the bar of keys that
 * never wraps, and the server log lines the session turns into lines and swaps.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, Fiber, Option, Stream } from "effect";
import type { DevEvent } from "./dev-events.ts";
import { clientLine, shows, stderrLevel } from "./dev-events.ts";
import { clientRun, serverLine, swapLine } from "./dev.ts";
import { barOf, lineOf, screenOf } from "./lines.ts";

const log = (source: string, level: "info" | "warn" | "error", text: string): DevEvent => ({ _tag: "Log", source, level, text });

describe("the lines", () => {
  test("put the source in front, colored only with color", () => {
    expect(lineOf({ event: log("main", "info", "Done (3.2s)!"), color: false })).toEqual(Option.some("main    │ Done (3.2s)!"));
    const colored = Option.getOrElse(lineOf({ event: log("main", "error", "boom"), color: true }), () => "");
    expect(colored).toContain("\u001b[31mboom");
    expect(lineOf({ event: log("a-long-instance", "info", "x"), color: false })).toEqual(Option.some("a-long… │ x"));
    expect(lineOf({ event: log("dev", "info", "Join here\nDevtools: there"), color: false })).toEqual(Option.some("dev     │ Join here\ndev     │ Devtools: there"));
  });

  test("print what a server, an RCON answer or a child says as text only: no escape sequence or control character reaches the terminal", () => {
    const line = (text: string) => Option.getOrElse(lineOf({ event: log("main", "info", text), color: false }), () => "");
    // OSC 52 would put a command on the clipboard, OSC 0 set the window title, OSC 8 hide a link behind its text.
    expect(line("hi\u001b]52;c;cm0gLXJmIH4=\u0007there")).toBe("main    │ hithere");
    expect(line("\u001b]0;owned\u0007title")).toBe("main    │ title");
    expect(line("\u001b]8;;https://evil.example\u001b\\docs\u001b]8;;\u001b\\")).toBe("main    │ docs");
    // A carriage return would go back to the line's start and print another source over this one.
    expect(line("ok\rdev     │ forged")).toBe("main    │ okdev     │ forged");
    // Cursor moves, a screen clear, the C1 CSI and NUL go; a tab stays, and each line keeps its source.
    expect(line("a\u001b[2J\u001b[1;1Hb\u009b31mc\u0000d\te\nf\u0007g")).toBe("main    │ abcd\te\nmain    │ fg");
    expect(lineOf({ event: log("ma\u001b[31min", "info", "x"), color: false })).toEqual(Option.some("main    │ x"));
  });

  test("tell a swap as one line, with how long it took and who stayed", () => {
    const swap: DevEvent = { _tag: "Swapped", server: "main", bundle: "mygame", revision: "6700665a", first: false, millis: 109, players: 1 };
    expect(lineOf({ event: swap, color: false })).toEqual(Option.some("main    │ swapped in mygame 6700665a in 109 ms, 1 player stayed"));
  });

  test("hide the API's, the relay's and the host's chatter by default, never their errors", () => {
    expect(shows("default")(log("api", "info", "GET /v1/instances 200"))).toBe(false);
    expect(shows("default")(log("relay", "warn", "a peer went away"))).toBe(true);
    expect(shows("default")(log("main", "info", "Done"))).toBe(true);
    expect(shows("default")(log("main", "info", "Thread RCON Client /127.0.0.1 started"))).toBe(false);
    expect(shows("default")(log("relay", "info", "✓ relay stopped (0.1 s)"))).toBe(true);
    expect(shows("all")(log("api", "info", "GET /v1/instances 200"))).toBe(true);
    expect(shows("server")(log("build", "info", "installed"))).toBe(false);
    expect(shows("server")(log("server", "info", "Done"))).toBe(true);
    expect(shows("build")(log("main", "info", "Done"))).toBe(false);
  });

  test("keep the bar on one row at every width, its keys first", () => {
    const status = { joins: Option.some("localhost:25865"), instances: new Map([["main", { phase: "Ready", players: 2 }]]), serverUp: false };
    for (const columns of [20, 40, 60, 80, 120, 200]) {
      const bar = barOf({ status, filter: "default", columns, color: false, stopping: false, editor: "Cursor" });
      expect(Bun.stringWidth(bar)).toBeLessThan(columns);
    }
    const wide = barOf({ status, filter: "default", columns: 200, color: false, stopping: false, editor: "Cursor" });
    expect(wide).toContain("main ready 2p");
    expect(wide).toContain("[e] Cursor");
    expect(wide).toContain("[/] console");
    const narrow = barOf({ status, filter: "default", columns: 80, color: false, stopping: false, editor: "Cursor" });
    expect(narrow).toContain("main ready 2p");
    expect(narrow).toContain("[x] quit");
    expect(narrow).not.toContain("[y] copy");
  });
});

describe("a client's lines", () => {
  const shown = { level: "info", detail: false } as const;
  const at = (text: string, previous: { readonly level: "info" | "warn" | "error"; readonly detail: boolean } = shown) =>
    clientLine({ text, fallback: "info", previous });

  test("show what a developer needs, by Minecraft's own level, and leave the rest to all", () => {
    expect(at("[12:00:01] [Render thread/INFO]: Created: 1024x512x0 minecraft:textures/atlas/shield_patterns.png-atlas")).toEqual({ level: "info", detail: true });
    expect(at("[12:00:01] [Render thread/INFO]: Resizing Chunk Sections UBO, capacity limit of 2 reached during a single frame. New capacity will be 4.")).toEqual({ level: "info", detail: true });
    expect(at("[12:00:02] [Render thread/INFO]: Connecting to localhost, 25565")).toEqual({ level: "info", detail: false });
    expect(at("[12:00:03] [Render thread/INFO]: [System] [CHAT] Dev joined the game")).toEqual({ level: "info", detail: false });
    expect(at("[12:00:03] [Render thread/INFO]: Watching /tmp/Dev/minekube/bundles for bundles (JS engine: Oracle GraalVM)")).toEqual({ level: "info", detail: false });
    expect(at("[12:00:03] [Render thread/INFO]: [tui-game] score 3")).toEqual({ level: "info", detail: false });
    expect(at("[12:00:04] [Render thread/INFO]: Disconnected from server")).toEqual({ level: "info", detail: false });
    // Its level, not the words: an INFO line that says "Failed" is no error.
    expect(at("[12:00:05] [Download-1/INFO]: Could not authorize you against Realms server: Failed to parse into SignedJWT")).toEqual({ level: "info", detail: true });
    expect(at("[12:00:05] [Render thread/WARN]: Missing sound for event")).toEqual({ level: "warn", detail: false });
    expect(at("[12:00:05] [Download-2/ERROR]: Failed to fetch Realms feature flags")).toEqual({ level: "error", detail: false });
  });

  test("show a line that goes on the one before as that one, and mk client's own as it says", () => {
    const hidden = { level: "info", detail: true } as const;
    expect(at("WARNING: Output of vertex shader '_interface_variable_00' not read by fragment shader", hidden)).toEqual(hidden);
    expect(at("\tat java.base/java.lang.Thread.run(Thread.java:1474)", { level: "error", detail: false })).toEqual({ level: "error", detail: false });
    expect(at("com.mojang.authlib.exceptions.InvalidCredentialsException: Status: 401", { level: "warn", detail: false })).toEqual({ level: "warn", detail: false });
    expect(clientLine({ text: "[daemon] exited (exit code 0)", fallback: "info", previous: hidden })).toEqual({ level: "info", detail: false });
    expect(shows("default")({ _tag: "Log", source: "client", level: "info", text: "atlas", detail: true })).toBe(false);
    expect(shows("all")({ _tag: "Log", source: "client", level: "info", text: "atlas", detail: true })).toBe(true);
  });

  test("end when the client exits, while the daemon started for it runs on, none of its lines among them", () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      // As the daemon: it runs until mk dev stops, and says every line of its client again.
      const daemon = yield* Effect.forkScoped(Stream.runDrain(Stream.concat(Stream.make(log("daemon", "info", "[12:00:00] [Render thread/INFO]: Stopping!")), Stream.never)));
      let started = 0;
      const lines = yield* Stream.runCollect(clientRun({
        name: "Dev",
        daemonRuns: false,
        startDaemon: Effect.sync(() => {
          started += 1;
        }),
        daemonUp: Effect.succeed(true),
        client: Stream.make(log("client", "info", "[12:00:00] [Render thread/INFO]: Created: 512x256x0 atlas"), log("client", "info", "[12:00:00] [Render thread/INFO]: Stopping!"), log("client", "info", "mk client --name Dev exited with code 0")),
        daemonLog: "daemon.log",
      }));
      expect(started).toBe(1);
      expect(Array.map(lines, (event) => (event._tag === "Log" ? [event.source, event.detail === true] : event._tag === "ClientStatus" ? [event.state] : []))).toEqual([
        ["Starting"],
        ["client", true],
        ["client", false],
        ["client", false],
        ["Exited"],
      ]);
      expect(daemon.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(daemon);
    }))));
});

describe("the screen for docs", () => {
  const session: ReadonlyArray<DevEvent> = [
    { _tag: "Session", project: "my-game", root: "~/Minekube/my-game", bundles: [{ name: "my-game", platform: "paper" }], joins: "localhost:25565", instances: ["main"], servers: [] },
    log("build", "info", "my-game (paper): installed 912 KB in 104 ms"),
    log("api", "info", "GET /v1/instances 200"),
    { _tag: "InstanceStatus", name: "main", phase: "Ready", desired: "Running", players: 1, maxPlayers: 20, bundles: [] },
    log("main", "warn", "Can't keep up! Is the server overloaded?"),
    { _tag: "Swapped", server: "main", bundle: "my-game", revision: "6700665a", first: false, millis: 109, players: 1 },
  ];

  test("is the lines the filter shows and the bar, the same each time, colored only with color", () => {
    const screen = screenOf({ events: session, columns: 84, color: false, editor: "Zed" });
    expect(screen).toBe(Array.join([
      "build   │ my-game (paper): installed 912 KB in 104 ms",
      "main    │ Ready, 1/20 players",
      "main    │ Can't keep up! Is the server overloaded?",
      "main    │ swapped in my-game 6700665a in 109 ms, 1 player stayed",
      // 84 columns are too few for the join address beside the keys: the instances' state stays.
      " main ready 1p  │  [c] client  [l] logs: default  [e] Zed  [/] console  [x] quit",
    ], "\n"));
    expect(screenOf({ events: session, columns: 84, color: false, editor: "Zed" })).toBe(screen);
    expect(Bun.stripANSI(screenOf({ events: session, columns: 84, color: true, editor: "Zed" }))).toBe(screen);
  });
});

describe("a line on stderr", () => {
  test("is an error, but for a warning and cargo's progress", () => {
    expect(stderrLevel("FAILURE: Build failed with an exception.")).toBe("error");
    expect(stderrLevel("Warning: mk dev does not see the instances of dev")).toBe("warn");
    expect(stderrLevel("warning: unused variable: `x`")).toBe("warn");
    expect(stderrLevel("   Compiling connector v0.1.0 (/repo/packages/connector)")).toBe("info");
    expect(stderrLevel("    Finished `release` profile [optimized] target(s) in 41.20s")).toBe("info");
    expect(stderrLevel(" Downloading crates ...")).toBe("info");
    expect(stderrLevel("  Downloaded iroh v0.35.0")).toBe("info");
    expect(stderrLevel("    Blocking waiting for file lock on build directory")).toBe("info");
    // Not cargo's: not padded to its column, or no word after the verb.
    expect(stderrLevel("Compiling failed")).toBe("error");
    expect(stderrLevel("            Compiling x")).toBe("error");
    expect(stderrLevel("   Finished")).toBe("error");
  });
});

describe("a server's log", () => {
  test("loses Paper's time, and keeps its level", () => {
    expect(serverLine({ line: "[12:00:01 WARN]: Can't keep up!", before: "info" })).toEqual({ level: "warn", text: "Can't keep up!" });
    expect(serverLine({ line: "[12:00:01 INFO]: Done (3.2s)!", before: "error" })).toEqual({ level: "info", text: "Done (3.2s)!" });
    // logs/latest.log names the thread too.
    expect(serverLine({ line: "[15:06:25] [Server thread/WARN]: Can't keep up!", before: "info" })).toEqual({ level: "warn", text: "Can't keep up!" });
    expect(serverLine({ line: "[15:06:50] [RCON Client /127.0.0.1 #2/INFO]: Thread RCON Client /127.0.0.1 shutting down", before: "error" })).toEqual({
      level: "info",
      text: "Thread RCON Client /127.0.0.1 shutting down",
    });
    // A stack trace's lines are the level of the line they follow.
    expect(serverLine({ line: "\tat com.example.Main.run(Main.java:1)", before: "error" })).toEqual({ level: "error", text: "\tat com.example.Main.run(Main.java:1)" });
  });

  test("tells the runtime's swaps", () => {
    expect(swapLine.exec("[Minekube] Reloaded tui-game (3f2a91c0)")?.slice(1)).toEqual(["Reloaded", "tui-game", "3f2a91c0"]);
    expect(swapLine.exec("[Minekube] Installed tui-game (3f2a91c0)")?.[1]).toBe("Installed");
    expect(swapLine.exec("Uninstalled tui-game")).toBeNull();
  });
});
