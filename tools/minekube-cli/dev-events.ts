/**
 * What a `mk dev` session tells, as typed events: one `Stream` of them, which `mk dev` prints as lines with their
 * source (`lines.ts`; with a key bar for a person, without for a pipe or a coding agent), or shows in the full-screen
 * view of `--tui` (`dev-tui/`). The core's reports (`DevReport`, built and installed bundles) are among them,
 * as are the logs of the servers and instances, the API, the relay and the process host, and whatever else prints.
 */
import * as DevReport from "@minekube/vite/DevReport";
import { Platform } from "@minekube/vite/Config";
import { Array, Option, Schema, String } from "effect";
import { DeployProgress } from "./deploy-progress.ts";

/**
 * A line something in the session logged, and its source: `build` (Vite, the core), `dev` (`mk dev` itself), `host`,
 * `api`, `relay`, an instance by its name, `server` (the dev server), or a command a key started (`client`, `deploy`).
 */
export const Log = Schema.TaggedStruct("Log", {
  source: Schema.String,
  level: Schema.Literals(["info", "warn", "error"]),
  text: Schema.String,
  /** A routine line only `all` shows, such as most of what a Minecraft client logs (`clientLine`). */
  detail: Schema.optionalKey(Schema.Boolean),
});
export type Log = typeof Log.Type;

/**
 * A client a key started (`c`): `Starting` as it starts, `Exited` once it is gone (its window closed, or it failed
 * to start), when a key starts the next one. Its lines are `Log`s of `client`.
 */
export const ClientStatus = Schema.TaggedStruct("ClientStatus", {
  name: Schema.String,
  state: Schema.Literals(["Starting", "Exited"]),
});
export type ClientStatus = typeof ClientStatus.Type;

/** A server on this machine that `mk dev` installs bundles on, which `mk server` runs: up or not, by its status. */
export const DevServer = Schema.Struct({
  name: Schema.String,
  platform: Platform,
  /** Where it listens, `host:port`. */
  address: Schema.String,
  /** The command that starts it. */
  command: Schema.String,
});
export type DevServer = typeof DevServer.Type;

/** What the session develops, and where players join it. Comes once, when it is set up. */
export const Session = Schema.TaggedStruct("Session", {
  project: Schema.String,
  root: Schema.String,
  bundles: Schema.Array(Schema.Struct({ name: Schema.String, platform: Platform })),
  /** The network of the project's fixed instances, and the API that has it. */
  network: Schema.optionalKey(Schema.String),
  api: Schema.optionalKey(Schema.String),
  /** Where players join the fixed instances: the relay of this dev slot. */
  joins: Schema.optionalKey(Schema.String),
  instances: Schema.Array(Schema.String),
  servers: Schema.Array(DevServer),
  /** The URLs people open for the slot's HTTP services: their names through portless, else their loopback ports. */
  urls: Schema.optionalKey(Schema.Struct({ devtools: Schema.String, api: Schema.String, daemon: Schema.String })),
});
export type Session = typeof Session.Type;

/** A build of the server bundles went to the fixed instances, as version `revision`. */
export const Deployed = Schema.TaggedStruct("Deployed", {
  bundles: Schema.Array(Schema.String),
  instances: Schema.Array(Schema.String),
  revision: Schema.String,
});
export type Deployed = typeof Deployed.Type;

/** A fixed instance as the API shows it, each time what is shown changes. */
export const InstanceStatus = Schema.TaggedStruct("InstanceStatus", {
  name: Schema.String,
  phase: Schema.String,
  desired: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  players: Schema.Int,
  maxPlayers: Schema.Int,
  /** The SHA-256 of each bundle it runs, as its runtime last reported them. */
  bundles: Schema.Array(Schema.String),
});
export type InstanceStatus = typeof InstanceStatus.Type;

/** A dev server's status, each time it changes: whether it answers a status ping, and its players. */
export const ServerStatus = Schema.TaggedStruct("ServerStatus", {
  name: Schema.String,
  up: Schema.Boolean,
  /** Whether `mk dev` is starting it and it does not answer yet, rather than not running. */
  starting: Schema.Boolean,
  players: Schema.Int,
  maxPlayers: Schema.Int,
});
export type ServerStatus = typeof ServerStatus.Type;

/** A server's runtime started a bundle's revision, as its log says: the first time, or swapped in for the last one. */
export const Swapped = Schema.TaggedStruct("Swapped", {
  /** The instance's name, or `server` for the dev server. */
  server: Schema.String,
  bundle: Schema.String,
  revision: Schema.String,
  first: Schema.Boolean,
  /** From the build's install (or deploy, for an instance) to the swap, when this session saw both. */
  millis: Schema.optionalKey(Schema.Int),
  players: Schema.Int,
});
export type Swapped = typeof Swapped.Type;

export const DevEvent = Schema.Union([...DevReport.DevReport.members, Log, Session, Deployed, InstanceStatus, ServerStatus, Swapped, ClientStatus, DeployProgress]);
export type DevEvent = typeof DevEvent.Type;

/** A bundle revision as the runtimes name it: the first 8 characters of its SHA-256. */
export const revision = (sha256: string) => String.slice(sha256, 0, 8);

/** `players/max`, `-` for no limit. */
export const load = ({ players, maxPlayers }: { readonly players: number; readonly maxPlayers: number }) => `${players}/${maxPlayers === 0 ? "-" : maxPlayers}`;

/** How bad an event is: what goes to stderr in plain output, and what the full-screen view marks. */
export const level = (event: DevEvent): Log["level"] => {
  switch (event._tag) {
    case "Log":
      return event.level;
    case "BuildFailed":
    case "InstallFailed":
      return "error";
    case "InstanceStatus":
      return event.phase === "Failed" ? "error" : "info";
    case "DeployProgress":
      return event.step === "failed" ? "error" : "info";
    default:
      return "info";
  }
};

/** The short name of the dev server as a log source. */
export const devServerSource = "server";

/** Where an event comes from, as its line shows it. */
export const source = (event: DevEvent): string => {
  switch (event._tag) {
    case "Log":
      return event.source;
    case "ClientStatus":
      return "client";
    case "InstanceStatus":
      return event.name;
    case "ServerStatus":
      return devServerSource;
    case "Swapped":
      return event.server;
    case "Deployed":
    case "DeployProgress":
      return "deploy";
    default:
      return "build";
  }
};

/** Which lines show: by default all but the API's, the relay's and the process host's, whose warnings still do. */
export const filters = ["default", "all", "server", "build"] as const;
export type Filter = (typeof filters)[number];

/** Sources whose ordinary lines only `all` shows. */
const noisy = ["api", "relay", "host"];

/** Sources that are no server: `server` leaves them out. */
const notServers = ["build", "dev", "deploy", "client", "daemon", "docs", ...noisy];

/** Whether `filter` shows the event. */
export const shows = (filter: Filter) => (event: DevEvent) => {
  const from = source(event);
  switch (filter) {
    case "all":
      return true;
    case "server":
      return !Array.contains(notServers, from);
    case "build":
      return from === "build" || from === "deploy";
    case "default":
      if (event._tag === "Log" && event.detail === true) return false;
      return level(event) !== "info" || ((!Array.contains(noisy, from) || stopLine(event)) && !rconChatter(event));
  }
};

/** A line of Minecraft's log: `[12:34:56] [Render thread/INFO]: message`. */
const minecraftLine = /^\[\d{2}:\d{2}:\d{2}\] \[[^\]]*\/(?<severity>[A-Z]+)\]: (?<message>.*)$/u;

/**
 * What a developer needs of a client's routine lines: chat, joining and leaving a server, its stop, and the runtime's
 * own lines (its bundles, and each bundle's, `[<bundle>] …`).
 */
const clientNeeds = /\[CHAT\]|^Connecting to |disconnect|kicked|lost connection|^Stopping!|for bundles|^\[[\w.-]+\] /iu;

/** A line that goes on the one before it: a stack trace's, or the shader log Minecraft writes on lines of its own. */
const goesOn = /^(\s|Caused by\b|WARNING: |\.\.\. \d+ more)|^[\w$.]+(Exception|Error)\b/u;

/** How a client's line shows: its level, and whether only `all` shows it. */
export interface ClientShown {
  readonly level: Log["level"];
  readonly detail: boolean;
}

/**
 * How a line `mk client` prints shows, after the line before it (`previous`): a line of Minecraft's log by its own
 * level, WARN and ERROR always shown, INFO only when a developer needs it (`clientNeeds`), else a detail; a line
 * that goes on the one before as that one; any other line, `mk client`'s own, as `fallback` says.
 */
export const clientLine = ({ text, fallback, previous }: { readonly text: string; readonly fallback: Log["level"]; readonly previous: ClientShown }): ClientShown => {
  const line = minecraftLine.exec(text);
  if (line === null) return goesOn.test(text) ? previous : { level: fallback, detail: false };
  const severity = line.groups?.severity ?? "INFO";
  if (severity === "WARN") return { level: "warn", detail: false };
  if (severity === "ERROR" || severity === "FATAL") return { level: "error", detail: false };
  return { level: "info", detail: !clientNeeds.test(line.groups?.message ?? "") };
};

/**
 * Cargo's progress, which it writes on stderr with its verb right-aligned in 12 columns: `   Compiling relay v0.1.0`,
 * `    Finished \`release\` profile [optimized] target(s) in 41.20s`. A Gradle build in a checkout runs cargo for the
 * connector.
 */
const cargoProgress = new RegExp(
  `^(${Array.join(Array.map(["Adding", "Blocking", "Checking", "Compiling", "Downloaded", "Downloading", "Finished", "Fresh", "Locking", "Updating"], (verb) => String.padStart(12, " ")(verb)), "|")}) \\S`,
  "u",
);

/**
 * The level of a line a command printed on stderr: a warning when it starts so, as mk tells its own; cargo's progress
 * as information; anything else an error.
 */
export const stderrLevel = (text: string): Log["level"] => (/^warning\b/iu.test(text) ? "warn" : cargoProgress.test(text) ? "info" : "error");

/** What Paper says of each RCON connection, the console's own: one per command sent. */
const rconChatter = (event: DevEvent) => event._tag === "Log" && /^Thread RCON Client \S+ (started|shutting down)$/u.test(event.text);

/** The line that a part has stopped (`✓ relay stopped (0.2 s)`): shown of every part, the noisy ones too. */
export const stopLine = (event: DevEvent) => event._tag === "Log" && /^✓ [\w.-]+ stopped\b/u.test(event.text);

/**
 * `text` as a terminal may show it: without escape sequences (color, OSC 52 clipboard, OSC 8 links, the window
 * title) and every other control character but the tab, each of its lines so. What servers, RCON answers and child
 * processes say goes through here, so none of it moves the cursor, overwrites a line's source or reaches the terminal
 * as a command.
 */
export const printable = (text: string) =>
  Array.join(Array.map(String.split(text, /\r?\n/u), (line) => String.replace(Bun.stripANSI(line), /[^\P{Cc}\t]/gu, "")), "\n");

/** What `event` says, as one or more printable lines, or none for one that tells nothing on its own. */
export const describe = (event: DevEvent): Option.Option<string> => Option.map(told(event), printable);

const told = (event: DevEvent): Option.Option<string> => {
  switch (event._tag) {
    case "Watching":
    case "Installed":
    case "BuildFailed":
    case "InstallFailed":
      return Option.some(DevReport.describe(event));
    case "Log":
      return Option.some(event.text);
    case "Session":
      return Option.none();
    case "Deployed":
      return Option.some(`Deployed ${Array.join(event.bundles, ", ")} to ${Array.join(event.instances, ", ")} as version ${String.slice(event.revision, 0, 12)}`);
    case "InstanceStatus": {
      const running = Array.map(event.bundles, revision);
      return Option.some(
        `${event.phase}${event.reason === undefined ? "" : ` (${event.reason})`}, ${load(event)} players` +
          (running.length === 0 ? "" : `, running ${Array.join(running, ", ")}`),
      );
    }
    case "ServerStatus":
      return Option.some(event.up ? `${event.name} up, ${load(event)} players` : `${event.name} not running`);
    case "ClientStatus":
      // Its own lines say it.
      return Option.none();
    case "DeployProgress":
      return Option.some(event.text);
    case "Swapped": {
      const timing = event.millis === undefined ? "" : ` in ${event.millis} ms`;
      if (event.first) return Option.some(`started ${event.bundle} ${event.revision}${timing}`);
      const stayed = event.players === 0 ? "no player on it" : `${event.players} ${event.players === 1 ? "player" : "players"} stayed`;
      return Option.some(`swapped in ${event.bundle} ${event.revision}${timing}, ${stayed}`);
    }
  }
};
