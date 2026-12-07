/**
 * A `mk dev` session folded from its events, without any terminal: what each part is, the log, and what to do next.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option } from "effect";
import type { DevEvent } from "./dev-events.ts";
import type { DeployProgress } from "./deploy-progress.ts";
import { apply, type DevState, empty, keep, next, players, readyServers, runningClients } from "./dev-state.ts";

const sha = "3f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";
const newer = "9c8b7a65d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";

const session: DevEvent = {
  _tag: "Session",
  project: "tui-game",
  root: "/work/tui-game",
  bundles: [{ name: "game", platform: "paper" }],
  network: "dev",
  api: "http://127.0.0.1:26060",
  joins: "dev.localhost:26065",
  instances: ["main"],
  servers: [],
};

const fold = (events: ReadonlyArray<DevEvent>, state: DevState = empty) =>
  Array.reduce(events, state, (folded, event, index) => apply({ state: folded, event, at: 1000 + index }));

const installed = (sha256: string): DevEvent => ({ _tag: "Installed", name: "game", platform: "paper", bytes: 912_000, duration: 410, files: [], sha256 });
const ready = (players: number, bundles: ReadonlyArray<string>): DevEvent => ({ _tag: "InstanceStatus", name: "main", phase: "Ready", desired: "Running", players, maxPlayers: 20, bundles });
const texts = (steps: ReturnType<typeof next>) => Array.map(steps, (step) => Array.join(Array.map(step.parts, (part) => part.text), ""));
const context = { entry: Option.some("src/game.ts") };

describe("the session's state", () => {
  test("folds the bundles, the instances, the players and the last swap", () => {
    const state = fold([session, installed(sha), ready(1, [sha]), { _tag: "Swapped", server: "main", bundle: "game", revision: "3f2a91c0", first: false, millis: 540, players: 1 }]);
    expect(state.bundles).toEqual([{ name: "game", platform: "paper", at: 1001, outcome: { _tag: "Built", bytes: 912_000, duration: 410, sha256: sha }, good: sha }]);
    expect(players(state)).toBe(1);
    expect(readyServers(state)).toEqual(["main"]);
    expect(state.swap).toEqual({ server: "main", bundle: "game", revision: "3f2a91c0", first: false, millis: 540, players: 1, at: 1003 });
  });

  test("keeps every line, the routine ones of noisy sources marked quiet, and counts errors per source", () => {
    const state = fold([
      session,
      { _tag: "Log", source: "relay", level: "info", text: "accepted a connection" },
      { _tag: "Log", source: "relay", level: "error", text: "the backend refused" },
      { _tag: "Log", source: "main", level: "info", text: "Steve joined the game\n\nSteve: hi" },
    ]);
    expect(Array.map(state.log, (entry) => [entry.source, entry.text, entry.quiet])).toEqual([
      ["relay", "accepted a connection", true],
      ["relay", "the backend refused", false],
      ["main", "Steve joined the game", false],
      ["main", "Steve: hi", false],
    ]);
    expect(state.errors).toEqual({ relay: 1 });
  });

  test("knows from the session which client a key started still runs", () => {
    const started = fold([session, { _tag: "ClientStatus", name: "Dev", state: "Starting" }]);
    expect(runningClients(started)).toEqual(["Dev"]);
    expect(runningClients(fold([{ _tag: "ClientStatus", name: "Dev", state: "Exited" }], started))).toEqual([]);
  });

  test("keeps no escape sequence or control character a line carries", () => {
    const state = fold([{ _tag: "Log", source: "main", level: "info", text: "\u001b]52;c;aGk=\u0007copied \u001b[31mred\u001b[0m \rforged\u0000 tab\tkept" }]);
    expect(Array.map(state.log, (entry) => entry.text)).toEqual(["copied red forged tab\tkept"]);
  });

  test("keeps the newest lines only", () => {
    const state = fold(Array.makeBy(keep + 10, (index): DevEvent => ({ _tag: "Log", source: "build", level: "info", text: `line ${index}` })));
    expect(state.log).toHaveLength(keep);
    expect(state.log[0]?.text).toBe("line 10");
  });

  test("a failed build keeps the error Vite printed, and the build the servers keep", () => {
    const state = fold([
      session,
      installed(sha),
      { _tag: "Log", source: "build", level: "error", text: "src/game.ts:12:5 Type 'string' is not assignable to type 'number'." },
      { _tag: "BuildFailed", name: "game" },
    ]);
    expect(state.bundles[0]?.outcome).toEqual({ _tag: "Broken", reason: "src/game.ts:12:5 Type 'string' is not assignable to type 'number'." });
    expect(state.bundles[0]?.good).toBe(sha);
    expect(texts(next({ state, ...context }))).toEqual([
      "game did not build. The servers keep running 3f2a91c0, players stay.",
      "src/game.ts:12:5 Type 'string' is not assignable to type 'number'.",
      "Fix it and save; e opens the editor.",
    ]);
  });
});

describe("what to do next", () => {
  test("waits while it sets up, then says where to join and what to edit", () => {
    expect(texts(next({ state: empty, ...context }))).toEqual(["Setting up: the types, the local API, the relay and the servers…"]);
    expect(texts(next({ state: fold([session]), ...context }))).toEqual(["Building the bundles and starting the servers…"]);
    expect(texts(next({ state: fold([session, installed(sha), ready(0, [sha])]), ...context }))).toEqual([
      "Join dev.localhost:26065 in Minecraft (Multiplayer → Direct Connection), or press c for a client.",
      "Edit src/game.ts and save: it swaps in, players stay connected.",
    ]);
  });

  test("after a swap, says how it went and to deploy", () => {
    const state = fold([session, installed(sha), ready(1, [sha]), installed(newer), { _tag: "Swapped", server: "main", bundle: "game", revision: "9c8b7a65", first: false, millis: 540, players: 1 }]);
    expect(texts(next({ state, ...context }))).toEqual([
      "Swapped game 9c8b7a65 into main in 540 ms, 1 player stayed.",
      "Press d to put it online (mk deploy).",
      "Keep editing src/game.ts; every save swaps in.",
    ]);
  });

  test("follows a deploy in place of the next steps, then says where it is online", () => {
    const swapped = [session, installed(sha), ready(1, [sha]), installed(newer), { _tag: "Swapped", server: "main", bundle: "game", revision: "9c8b7a65", first: false, millis: 540, players: 1 }] as const;
    const progress = (step: DeployProgress["step"], text: string, more: Partial<DeployProgress> = {}): DeployProgress => ({ _tag: "DeployProgress", target: "prod", step, text, ...more });
    const built = progress("built", "Built game (paper, 12 KB) into dist", { millis: 800 });
    expect(texts(next({ state: fold([...swapped, built]), ...context }))).toEqual(["Built game (paper, 12 KB) into dist", "Deploying to prod…"]);
    const deployed = progress("deployed", "Deployed version 0123456789ab to prod: game (paper, 12 KB)", { version: "0123456789ab", joins: "play.g.minekube.net" });
    const rollout = (text: string) => progress("rollout", text, { instances: [] });
    const rolling = fold([...swapped, built, deployed, rollout("lobby-1 swapping it in"), rollout("lobby-1 runs it")]);
    expect(texts(next({ state: rolling, ...context }))).toEqual(["Built game (paper, 12 KB) into dist", "Deployed version 0123456789ab to prod: game (paper, 12 KB)", "lobby-1 runs it"]);
    const online = fold([...swapped, built, deployed, progress("done", "Online: players join play.g.minekube.net", { version: "0123456789ab", joins: "play.g.minekube.net" })]);
    expect(texts(next({ state: online, ...context }))[1]).toBe("Online at play.g.minekube.net as version 0123456789ab.");
    const failed = fold([...swapped, progress("failed", "Not deployed: nothing changed.")]);
    expect(texts(next({ state: failed, ...context }))).toEqual(["Not deployed: nothing changed.", "Its lines are under ←→ (deploy); d deploys again."]);
    expect(texts(next({ state: apply({ state: failed, event: swapped[4], at: 9 }), ...context }))[0]).toBe("Swapped game 9c8b7a65 into main in 540 ms, 1 player stayed.");
  });

  test("names an instance that sleeps, and one that failed", () => {
    const sleeping = fold([session, installed(sha), { _tag: "InstanceStatus", name: "main", phase: "Stopped", desired: "Stopped", players: 0, maxPlayers: 20, bundles: [] }]);
    expect(texts(next({ state: sleeping, ...context }))[1]).toBe("main sleeps; a login wakes it.");
    const failed = fold([session, installed(sha), { _tag: "InstanceStatus", name: "main", phase: "Failed", desired: "Running", reason: "exit code 1", players: 0, maxPlayers: 20, bundles: [] }]);
    expect(texts(next({ state: failed, ...context }))[0]).toBe("main failed: exit code 1.");
  });
});
