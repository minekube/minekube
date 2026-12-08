/**
 * Sessions of `mk dev` for the full-screen view's tests: each state a person sees, as the events that lead to it.
 * Times are fixed, so every frame is the same on every machine.
 */
import { Array } from "effect";
import type { DevEvent } from "../dev-events.ts";
import type { Model, Plan, Props, Versions } from "./model.ts";
import type { Setup } from "../deploy-setup.ts";
import { event, initial } from "./update.ts";

/** 12:00:00 on a day, UTC. */
export const noon = Date.UTC(2026, 11, 7, 12, 0, 0);

export const sha = "3f2a91c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";
export const newer = "9c8b7a65d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8";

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
  bundles: [{ name: "game", platform: "paper" }],
  network: "dev",
  api: "http://127.0.0.1:26060",
  joins: "dev.localhost:26065",
  instances: ["main"],
  servers: [],
  urls: { api: "https://api.tui-game.localhost", devtools: "https://devtools.tui-game.localhost", daemon: "https://daemon.tui-game.localhost" },
};

const log = (source: string, text: string, level: "info" | "warn" | "error" = "info"): DevEvent => ({ _tag: "Log", source, level, text });
const installed = (sha256: string): DevEvent => ({ _tag: "Installed", name: "game", platform: "paper", bytes: 912_000, duration: 410, files: ["main"], sha256 });
const ready = (players: number, bundles: ReadonlyArray<string>): DevEvent => ({ _tag: "InstanceStatus", name: "main", phase: "Ready", desired: "Running", players, maxPlayers: 20, bundles });

/** Just started: the session is known, nothing built or running yet. */
export const starting: ReadonlyArray<DevEvent> = [
  session,
  log("dev", "Generating the types of Paper 1.21.11 for the project"),
  log("build", "vite v8.0.0 building for production..."),
];

/** Running: built, swapped once, a player on, and a log with every kind of line. */
export const running: ReadonlyArray<DevEvent> = [
  ...starting,
  installed(sha),
  { _tag: "InstanceStatus", name: "main", phase: "Starting", desired: "Running", players: 0, maxPlayers: 20, bundles: [] },
  log("main", "Starting minecraft server version 1.21.11"),
  log("main", "Done (4.211s)! For help, type \"help\""),
  ready(0, [sha]),
  log("relay", "accepted a connection from 127.0.0.1:53122"),
  { _tag: "ClientStatus", name: "Dev", state: "Starting" },
  log("main", "Dev joined the game"),
  ready(1, [sha]),
  ...Array.makeBy(14, (index) => log("main", `[game] tick ${index}: 1 player, 3 entities`)),
  log("main", "Can't keep up! Is the server overloaded? Running 2032ms or 40 ticks behind", "warn"),
  { _tag: "Log", source: "client", level: "info", text: "[Render thread/INFO]: Reloading ResourceManager: vanilla", detail: true },
  installed(newer),
  { _tag: "Swapped", server: "main", bundle: "game", revision: "9c8b7a65", first: false, millis: 540, players: 1 },
  ready(1, [newer]),
  log("main", "A very long line of the game that goes on and on, far past the width of any pane, so it wraps under itself and keeps its time and source on the first row only"),
];

/** A save that did not build: the servers keep the last build. */
export const buildFailed: ReadonlyArray<DevEvent> = [
  ...running,
  log("build", "src/game.ts:12:5 - error TS2322: Type 'string' is not assignable to type 'number'.", "error"),
  { _tag: "BuildFailed", name: "game" },
];

export const plan: Plan = {
  target: "prod",
  where: "prod (every server in play)",
  api: "https://api.minekube.com",
  commit: "3f2a91c0d1e2-dirty",
  bundles: ["game"],
  leaving: [],
};

/** A deploy that takes a bundle off the servers, which the dialog says before it does. */
export const leavingPlan: Plan = {
  ...plan,
  leaving: ["A bundle of version 0b1c2d3e4f5a, which runs there now, is not in this one:", "lobby (velocity), on every server prod picks"],
};

/** The `vite.config.ts` of a project from `mk init` with a game, its target still a comment. */
export const initConfig = Array.join([
  'import { minekube } from "@minekube/vite";',
  'import { defineConfig } from "vite";',
  "",
  "export default defineConfig({",
  "  plugins: [",
  "    minekube({",
  "      // What the project builds: each bundle's platform and the module whose default export it is.",
  "      bundles: {",
  '        game: { platform: "paper", entry: "src/game.ts" },',
  "      },",
  '      paper: { version: "26.3" },',
  '      api: "https://api.minekube.com",',
  "      // Where `mk deploy` rolls the bundles out: a network (mk network create) and the servers a selector picks",
  '      // there, "*" for every one.',
  "      // targets: {",
  '      //   prod: { network: "my-game", selector: "*" },',
  "      // },",
  "    }),",
  "  ],",
  "});",
  "",
], "\n");

/** `d` in a project without a target, at an API where the account owns `play`. */
export const noTarget: Setup = {
  why: "noTarget",
  api: "https://api.minekube.com",
  target: "prod",
  network: null,
  owned: ["play"],
  create: "my-game",
  reason: null,
  source: initConfig,
};

/** The versions of `prod`, the middle one running. */
export const versions: Versions = {
  target: "prod",
  where: "prod (every server in play)",
  versions: [
    { id: "7d1e2f3a4b5c", at: noon - 120_000, by: "robin", about: "game (paper 1.21.8)  \"Faster rounds\"  v3", live: false },
    { id: "0b1c2d3e4f5a", at: noon - 3_600_000 * 5, by: "robin", about: "game (paper 1.21.8)  v2", live: true },
    { id: "5e6f7a8b9c0d", at: noon - 86_400_000 * 3, by: "robin", about: "game (paper 1.21.8)  v1", live: false },
  ],
};

/** A deploy of `d`, built and uploaded, its rollout on its way. */
export const deploying: ReadonlyArray<DevEvent> = [
  ...running,
  { _tag: "DeployProgress", target: "prod", step: "built", text: "Built game (paper, 14 KB) into dist", millis: 900 },
  { _tag: "DeployProgress", target: "prod", step: "deployed", text: "Deployed version 7d1e2f3a4b5c to prod (every server in play): game (paper, 14 KB)", version: "7d1e2f3a4b5c", joins: "play.g.minekube.net" },
  { _tag: "DeployProgress", target: "prod", step: "rollout", text: "lobby-1 runs it · lobby-2 swapping it in", millis: 2000, instances: [{ name: "lobby-1", state: "runs" }, { name: "lobby-2", state: "swapping" }] },
];

/** The Model the view holds after `events`, each a second after the last. */
export const fold = ({ model, events }: { readonly model: Model; readonly events: ReadonlyArray<DevEvent> }): Model =>
  Array.reduce(events, model, (folded, one, index) => event({ model: folded, message: { _tag: "Event", event: one, at: noon + index * 1000 } }));

/** The Model a view of `size` starts with. */
export const start = (size: { readonly columns: number; readonly rows: number }): Model => initial(props(size));
