/**
 * A `mk dev` session folded from its events, without any terminal: what each part is, the log, and what to do next.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option } from "effect";
import { type DevEvent, stackEvent } from "./dev-events.ts";
import type { Action, Status } from "./stack-events.ts";
import { apply, changed, type DevState, empty, failedResources, keep, next, players, readyServers, resourcesOf, runningClients } from "./dev-state.ts";

const session: DevEvent = {
  _tag: "Session",
  project: "tui-game",
  root: "/work/tui-game",
  stage: "local",
  api: "http://127.0.0.1:26060",
  joins: "localhost:26065",
  network: "tui-game",
};

const fold = (events: ReadonlyArray<DevEvent>, state: DevState = empty) =>
  Array.reduce(events, state, (folded, event, index) => apply({ state: folded, event, at: 1000 + index }));

const server = "tui-game/main";
const ready = (players: number, bundles: ReadonlyArray<string>): DevEvent => ({ _tag: "InstanceStatus", name: server, phase: "Ready", desired: "Running", players, maxPlayers: 20, bundles });
const planning: DevEvent = stackEvent({ type: "plan.phase", phase: "computing-plan" });
const planReady: DevEvent = stackEvent({ type: "plan.phase", phase: "plan-ready" });
const planned = (id: string, action: Action): DevEvent => stackEvent({ type: "plan.resource.completed", fqn: id, logicalId: id, resourceType: "Minekube.Thing", action });
const applying = (id: string, status: Status): DevEvent => stackEvent({ type: "apply.resource.status", fqn: id, id, resourceType: "Minekube.Thing", status });
const note = (id: string, message: string): DevEvent => stackEvent({ type: "apply.resource.note", fqn: id, id, message });
const first: ReadonlyArray<DevEvent> = [planning, planned("Server", "create"), planned("Deploy", "create"), planReady];
const created: ReadonlyArray<DevEvent> = [applying("Server", "creating"), applying("Server", "created"), applying("Deploy", "creating"), applying("Deploy", "created")];
const texts = (steps: ReturnType<typeof next>) => Array.map(steps, (step) => Array.join(Array.map(step.parts, (part) => part.text), ""));
const context = { entry: Option.some("src/game.ts") };

describe("the session's state", () => {
  test("folds the stack's resources: what the plan does to each, and where applying left it", () => {
    const planned_ = fold([session, ...first]);
    expect(planned_.cycle).toEqual({ phase: "applying", count: 1, at: 1001 });
    expect(Array.map(resourcesOf(planned_), ({ id, action, status }) => [id, action, status])).toEqual([["Deploy", "create", null], ["Server", "create", null]]);
    expect(Array.map(changed(planned_), ({ id }) => id)).toEqual(["Deploy", "Server"]);
    const done = fold(created, planned_);
    expect(done.cycle.phase).toBe("idle");
    expect(Array.map(resourcesOf(done), ({ id, status }) => [id, status])).toEqual([["Deploy", "created"], ["Server", "created"]]);
  });

  test("a new plan starts over what is planned, and the stack is at rest once a plan changes nothing", () => {
    const done = fold([session, ...first, ...created]);
    const again = fold([planning, planned("Server", "noop"), planned("Deploy", "noop"), planReady], done);
    expect(again.cycle).toEqual({ phase: "idle", count: 2, at: 1000 });
    expect(changed(again)).toEqual([]);
    // Where applying left a resource stays as it is.
    expect(Array.map(resourcesOf(again), ({ status }) => status)).toEqual(["created", "created"]);
    expect(fold([planning], done).cycle.phase).toBe("planning");
  });

  test("keeps what a provider said of a resource, until the next plan", () => {
    const state = fold([session, ...first, note("Deploy", "game built: runs version e0e8d556504c")]);
    expect(resourcesOf(state)[0]?.notes).toEqual(["game built: runs version e0e8d556504c"]);
    expect(resourcesOf(fold([planning], state))[0]?.notes).toEqual([]);
  });

  test("tells the plan and each change as lines of the stack, but not what stays as it is", () => {
    const state = fold([session, planning, planned("Server", "create"), planned("Paper", "noop"), planReady, applying("Server", "creating")]);
    expect(Array.map(state.log, (entry) => [entry.source, entry.text])).toEqual([
      ["stack", "Planning the stack"],
      ["stack", "plan: create Server (Minekube.Thing)"],
      ["stack", "Server: creating"],
    ]);
  });

  test("folds the servers, the players and the last swap", () => {
    const state = fold([session, ready(1, ["3f2a91c0d1e2"]), { _tag: "Swapped", server, bundle: "game", revision: "3f2a91c0", first: false, players: 1 }]);
    expect(players(state)).toBe(1);
    expect(readyServers(state)).toEqual([server]);
    expect(state.swap).toEqual({ server, bundle: "game", revision: "3f2a91c0", first: false, players: 1, at: 1002 });
  });

  test("keeps every line, the routine ones of noisy sources marked quiet, and counts errors per source", () => {
    const state = fold([
      session,
      { _tag: "Log", source: "relay", level: "info", text: "accepted a connection" },
      { _tag: "Log", source: "relay", level: "error", text: "the backend refused" },
      { _tag: "Log", source: server, level: "info", text: "Steve joined the game\n\nSteve: hi" },
    ]);
    expect(Array.map(state.log, (entry) => [entry.source, entry.text, entry.quiet])).toEqual([
      ["relay", "accepted a connection", true],
      ["relay", "the backend refused", false],
      [server, "Steve joined the game", false],
      [server, "Steve: hi", false],
    ]);
    expect(state.errors).toEqual({ relay: 1 });
  });

  test("knows from the session which client a key started still runs", () => {
    const started = fold([session, { _tag: "ClientStatus", name: "Dev", state: "Starting" }]);
    expect(runningClients(started)).toEqual(["Dev"]);
    expect(runningClients(fold([{ _tag: "ClientStatus", name: "Dev", state: "Exited" }], started))).toEqual([]);
  });

  test("keeps no escape sequence or control character a line carries", () => {
    const state = fold([{ _tag: "Log", source: server, level: "info", text: "\u001b]52;c;aGk=\u0007copied \u001b[31mred\u001b[0m \rforged\u0000 tab\tkept" }]);
    expect(Array.map(state.log, (entry) => entry.text)).toEqual(["copied red forged tab\tkept"]);
  });

  test("keeps the newest lines only", () => {
    const state = fold(Array.makeBy(keep + 10, (index): DevEvent => ({ _tag: "Log", source: "stack", level: "info", text: `line ${index}` })));
    expect(state.log).toHaveLength(keep);
    expect(state.log[0]?.text).toBe("line 10");
  });

  test("a resource that failed counts as an error of the stack, with what its provider said", () => {
    const state = fold([session, ...first, note("Deploy", "the build failed: src/game.ts:12:5"), applying("Deploy", "failed")]);
    expect(Array.map(failedResources(state), ({ id }) => id)).toEqual(["Deploy"]);
    expect(state.errors).toEqual({ stack: 1 });
    expect(texts(next({ state, ...context }))).toEqual([
      "Deploy failed. The servers keep what they run, players stay.",
      "the build failed: src/game.ts:12:5",
      "Fix it and save: the stack plans again on every save; e opens the editor.",
    ]);
  });
});

describe("what to do next", () => {
  test("waits while it sets up and while the stack applies, then says where to join and what to edit", () => {
    expect(texts(next({ state: empty, ...context }))).toEqual(["Setting up: the local API, the relay and the stack…"]);
    expect(texts(next({ state: fold([session, planning]), ...context }))).toEqual(["Planning the stack…"]);
    expect(texts(next({ state: fold([session, ...first]), ...context }))).toEqual(["Applying 2 changes to the stack…"]);
    expect(texts(next({ state: fold([session, ...first, ...created]), ...context }))).toEqual(["Starting the servers: the first start downloads them and takes a minute."]);
    expect(texts(next({ state: fold([session, ...first, ...created, ready(0, ["3f2a91c0d1e2"])]), ...context }))).toEqual([
      "Join tui-game.localhost:26065 in Minecraft (Multiplayer → Direct Connection), or press c for a client.",
      "Edit src/game.ts and save: it swaps in, players stay connected.",
    ]);
  });

  test("after a swap, says how it went and how to put it online", () => {
    const state = fold([session, ...first, ...created, ready(1, ["3f2a91c0d1e2"]), { _tag: "Swapped", server, bundle: "game", revision: "9c8b7a65", first: false, players: 1 }]);
    expect(texts(next({ state, ...context }))).toEqual([
      "Swapped game 9c8b7a65 into tui-game/main, 1 player stayed.",
      "Keep editing src/game.ts; every save swaps in.",
      "Put it online with mk deploy.",
    ]);
  });

  test("names a server that sleeps, and one that failed", () => {
    const sleeping = fold([session, ...first, ...created, { _tag: "InstanceStatus", name: server, phase: "Stopped", desired: "Stopped", players: 0, maxPlayers: 20, bundles: [] }]);
    expect(texts(next({ state: sleeping, ...context }))[1]).toBe("tui-game/main sleeps; a login wakes it.");
    const failed = fold([session, ...first, ...created, { _tag: "InstanceStatus", name: server, phase: "Failed", desired: "Running", reason: "exit code 1", players: 0, maxPlayers: 20, bundles: [] }]);
    expect(texts(next({ state: failed, ...context }))[0]).toBe("tui-game/main failed: exit code 1.");
  });
});
