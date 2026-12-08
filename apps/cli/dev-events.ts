/**
 * What a `mk dev` session tells, as typed events: one `Stream` of them, which `mk dev` shows in its full-screen view
 * for a person (`dev-tui/`), or prints as lines with their source for a pipe, a coding agent or `--plain`
 * (`lines.ts`). The stack's own events (`stack-events.ts`: what each change of the project plans and does to each
 * resource) are among them, as are the logs of the servers, the API, the relay and the process host, and whatever
 * else prints.
 */
import { Array, Option, Schema, String } from "effect";
import { StackEvent, type StackEvent as StackEventType } from "./stack-events.ts";

/**
 * A line something in the session logged, and its source: `stack` (Alchemy), `dev` (`mk dev` itself), `host`,
 * `api`, `relay`, a server by its `network/name`, or a command a key started (`client`).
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

/** What the session develops, and where players join it. Comes once, when it is set up. */
export const Session = Schema.TaggedStruct("Session", {
  project: Schema.String,
  root: Schema.String,
  /** The stage of the stack it runs, and the API it runs against. */
  stage: Schema.String,
  api: Schema.String,
  /** The relay of this dev slot, where `<network>.<relay>` leads to a network of the stack. */
  joins: Schema.optionalKey(Schema.String),
  /** The network the stack declares, once its servers are known: the one players join. */
  network: Schema.optionalKey(Schema.String),
});
export type Session = typeof Session.Type;

/** What Alchemy told of the stack: a plan or a change of a resource (`StackEvent`). */
export const Stack = Schema.TaggedStruct("Stack", { event: StackEvent });
export type Stack = typeof Stack.Type;

/** A server of the stack as the API shows it, each time what is shown changes: `name` is `network/server`. */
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

/** A server's runtime started a bundle's revision, as its log says: the first time, or swapped in for the last one. */
export const Swapped = Schema.TaggedStruct("Swapped", {
  /** The server's `network/name`. */
  server: Schema.String,
  bundle: Schema.String,
  revision: Schema.String,
  first: Schema.Boolean,
  players: Schema.Int,
});
export type Swapped = typeof Swapped.Type;

export const DevEvent = Schema.Union([Log, Session, Stack, InstanceStatus, Swapped, ClientStatus]);
export type DevEvent = typeof DevEvent.Type;

/** The event of the stack as a session event. */
export const stackEvent = (event: StackEventType): DevEvent => ({ _tag: "Stack", event });

/** What of the stack Alchemy said as a line, for the log: a plan's change, a resource's new state, a provider's note. */
const stackLine = (event: StackEventType): Option.Option<string> => {
  switch (event.type) {
    case "plan.phase":
      return event.phase === "computing-plan" ? Option.some("Planning the stack") : Option.none();
    case "plan.resource.completed":
      return event.action === "noop" ? Option.none() : Option.some(`plan: ${event.action} ${event.fqn} (${event.resourceType})`);
    case "apply.resource.status":
      return event.status === "pending" ? Option.none() : Option.some(`${event.fqn}: ${event.status}`);
    case "apply.resource.note":
      return Option.some(`${event.fqn}: ${event.message}`);
  }
};

/** A bundle revision as the runtimes name it: the first 8 characters of its SHA-256. */
export const revision = (sha256: string) => String.slice(sha256, 0, 8);

/** `players/max`, `-` for no limit. */
export const load = ({ players, maxPlayers }: { readonly players: number; readonly maxPlayers: number }) => `${players}/${maxPlayers === 0 ? "-" : maxPlayers}`;

/** How bad an event is: what goes to stderr in plain output, and what the full-screen view marks. */
export const level = (event: DevEvent): Log["level"] => {
  switch (event._tag) {
    case "Log":
      return event.level;
    case "Stack":
      return event.event.type === "apply.resource.status" && event.event.status === "failed" ? "error" : "info";
    case "InstanceStatus":
      return event.phase === "Failed" ? "error" : "info";
    default:
      return "info";
  }
};

/** Where an event comes from, as its line shows it. */
export const source = (event: DevEvent): string => {
  switch (event._tag) {
    case "Log":
      return event.source;
    case "ClientStatus":
      return "client";
    case "InstanceStatus":
      return event.name;
    case "Swapped":
      return event.server;
    case "Session":
    case "Stack":
      return "stack";
  }
};

/** Which lines show: by default all but the API's, the relay's and the process host's, whose warnings still do. */
export const filters = ["default", "all", "server", "stack"] as const;
export type Filter = (typeof filters)[number];

/** Sources whose ordinary lines only `all` shows. */
const noisy = ["api", "relay", "host"];

/** Sources that are no server: `server` leaves them out. */
const notServers = ["stack", "dev", "client", "daemon", "docs", ...noisy];

/** Whether `filter` shows the event. */
export const shows = (filter: Filter) => (event: DevEvent) => {
  const from = source(event);
  switch (filter) {
    case "all":
      return true;
    case "server":
      return !Array.contains(notServers, from);
    case "stack":
      return from === "stack";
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
    case "Log":
      return Option.some(event.text);
    case "Session":
      return Option.none();
    case "Stack":
      return stackLine(event.event);
    case "InstanceStatus": {
      const running = Array.map(event.bundles, revision);
      return Option.some(
        `${event.phase}${event.reason === undefined ? "" : ` (${event.reason})`}, ${load(event)} players` +
          (running.length === 0 ? "" : `, running ${Array.join(running, ", ")}`),
      );
    }
    case "ClientStatus":
      // Its own lines say it.
      return Option.none();
    case "Swapped": {
      if (event.first) return Option.some(`started ${event.bundle} ${event.revision}`);
      const stayed = event.players === 0 ? "no player on it" : `${event.players} ${event.players === 1 ? "player" : "players"} stayed`;
      return Option.some(`swapped in ${event.bundle} ${event.revision}, ${stayed}`);
    }
  }
};
