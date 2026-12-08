/**
 * Sessions of `mk dev` for the full-screen view's tests: each state a person sees, as the events that lead to it.
 * Times are fixed, so every frame is the same on every machine.
 */
import { Array } from "effect";
import { type DevEvent, stackEvent } from "../dev-events.ts";
import type { Action, Status } from "../stack-events.ts";
import type { Model, Props } from "./model.ts";
import { event, initial } from "./update.ts";

/** 12:00:00 on a day, UTC. */
export const noon = Date.UTC(2026, 11, 7, 12, 0, 0);

export const props = ({ columns, rows }: { readonly columns: number; readonly rows: number }): Props => ({
  columns,
  rows,
  now: noon + 60_000,
  editor: null,
  editors: [],
  entry: "src/game.ts",
  terminalEditor: null,
  zone: "UTC",
  theme: "dark",
});

const session: DevEvent = {
  _tag: "Session",
  project: "tui-game",
  root: "/work/tui-game",
  stage: "local",
  api: "http://127.0.0.1:26060",
  joins: "localhost:26065",
  network: "tui-game",
};

const server = "tui-game/main";
const sha = "3f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";
const newer = "9c8b7a65d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";

const log = (source: string, text: string, level: "info" | "warn" | "error" = "info"): DevEvent => ({ _tag: "Log", source, level, text });
const ready = (players: number, bundles: ReadonlyArray<string>): DevEvent => ({ _tag: "InstanceStatus", name: server, phase: "Ready", desired: "Running", players, maxPlayers: 20, bundles });

/** Alchemy starts planning the stack. */
const planning: DevEvent = stackEvent({ type: "plan.phase", phase: "computing-plan" });
const planReady: DevEvent = stackEvent({ type: "plan.phase", phase: "plan-ready" });
const planned = (id: string, resourceType: string, action: Action): DevEvent => stackEvent({ type: "plan.resource.completed", fqn: id, logicalId: id, resourceType, action });
const applying = (id: string, resourceType: string, status: Status): DevEvent => stackEvent({ type: "apply.resource.status", fqn: id, id, resourceType, status });
const note = (id: string, message: string): DevEvent => stackEvent({ type: "apply.resource.note", fqn: id, id, message });

/** The first plan creates the stack's four resources, which applying creates one after another. */
const firstPlan: ReadonlyArray<DevEvent> = [
  planning,
  planned("game", "Minekube.Paper.Bundle", "create"),
  planned("Paper", "Minekube.Paper", "create"),
  planned("Server", "Minekube.Instance", "create"),
  planned("Deploy/Dev", "Minekube.DeploymentDev", "create"),
  planReady,
];
const firstApply: ReadonlyArray<DevEvent> = [
  applying("game", "Minekube.Paper.Bundle", "creating"),
  applying("Paper", "Minekube.Paper", "creating"),
  applying("game", "Minekube.Paper.Bundle", "created"),
  applying("Paper", "Minekube.Paper", "created"),
  applying("Server", "Minekube.Instance", "creating"),
  applying("Server", "Minekube.Instance", "created"),
  applying("Deploy/Dev", "Minekube.DeploymentDev", "creating"),
  note("Deploy/Dev", "game built: tui-game runs version e0e8d556504c"),
  applying("Deploy/Dev", "Minekube.DeploymentDev", "created"),
];

/** A save: the plan updates the deployment and the game's bundle, and applying does. */
const save: ReadonlyArray<DevEvent> = [
  planning,
  planned("game", "Minekube.Paper.Bundle", "update"),
  planned("Paper", "Minekube.Paper", "noop"),
  planned("Server", "Minekube.Instance", "noop"),
  planned("Deploy/Dev", "Minekube.DeploymentDev", "update"),
  planReady,
  applying("game", "Minekube.Paper.Bundle", "updating"),
  applying("game", "Minekube.Paper.Bundle", "updated"),
  applying("Deploy/Dev", "Minekube.DeploymentDev", "updating"),
  note("Deploy/Dev", "game built: tui-game runs version 7d1e2f3a4b5c"),
  applying("Deploy/Dev", "Minekube.DeploymentDev", "updated"),
];

/** Just started: the session is known, nothing planned or running yet. */
export const starting: ReadonlyArray<DevEvent> = [
  session,
  log("dev", "Generating the types of Paper 26.3 for the project"),
  log("api", "Starting the API in workerd on http://localhost:26060"),
];

/** The first plan is applying: the stack's resources come up one by one. */
export const applyingFirst: ReadonlyArray<DevEvent> = [...starting, ...firstPlan, ...firstApply.slice(0, 5)];

/** Running: planned and applied, a player on, a save swapped in, and a log with every kind of line. */
export const running: ReadonlyArray<DevEvent> = [
  ...starting,
  ...firstPlan,
  ...firstApply,
  { _tag: "InstanceStatus", name: server, phase: "Starting", desired: "Running", players: 0, maxPlayers: 20, bundles: [] },
  log(server, "Starting minecraft server version 26.3"),
  log(server, "Done (4.211s)! For help, type \"help\""),
  ready(0, [sha]),
  log("relay", "accepted a connection from 127.0.0.1:53122"),
  { _tag: "ClientStatus", name: "Dev", state: "Starting" },
  log(server, "Dev joined the game"),
  ready(1, [sha]),
  ...Array.makeBy(14, (index) => log(server, `[game] tick ${index}: 1 player, 3 entities`)),
  log(server, "Can't keep up! Is the server overloaded? Running 2032ms or 40 ticks behind", "warn"),
  { _tag: "Log", source: "client", level: "info", text: "[Render thread/INFO]: Reloading ResourceManager: vanilla", detail: true },
  ...save,
  { _tag: "Swapped", server, bundle: "game", revision: "9c8b7a65", first: false, players: 1 },
  ready(1, [newer]),
  log(server, "A very long line of the game that goes on and on, far past the width of any pane, so it wraps under itself and keeps its time and source on the first row only"),
];

/** A save whose build failed: the servers keep what they run. */
export const buildFailed: ReadonlyArray<DevEvent> = [
  ...running,
  planning,
  planned("game", "Minekube.Paper.Bundle", "update"),
  planReady,
  applying("game", "Minekube.Paper.Bundle", "updating"),
  note("game", "src/game.ts:12:5 - error TS2322: Type 'string' is not assignable to type 'number'."),
  applying("game", "Minekube.Paper.Bundle", "failed"),
];

/** The Model the view holds after `events`, each a second after the last. */
export const fold = ({ model, events }: { readonly model: Model; readonly events: ReadonlyArray<DevEvent> }): Model =>
  Array.reduce(events, model, (folded, one, index) => event({ model: folded, message: { _tag: "Event", event: one, at: noon + index * 1000 } }));

/** The Model a view of `size` starts with. */
export const start = (size: { readonly columns: number; readonly rows: number }): Model => initial(props(size));
