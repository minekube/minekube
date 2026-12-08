/**
 * What a `mk dev` session is, folded from its events: the stack's resources and what each change of the project plans
 * and does to them, each server with its state and the revision it runs, the last swap, and the log. Pure and
 * Schema-typed, so the full-screen view (`dev-tui/`) keeps it as its Model and a test folds events without any
 * terminal.
 *
 * `next` says what a person does now, from the same state: join, edit and save, or fix what failed.
 */
import { Array, Option, Record, Schema, String } from "effect";
import { ClientStatus, describe, InstanceStatus, level, Log, Session, shows, source, type DevEvent } from "./dev-events.ts";
import { fold as foldResources, listed, type StackEvent, StackResource } from "./stack-events.ts";

/** A line of the log: when it came, its source and level, and whether the default view leaves it out as routine. */
export const Entry = Schema.Struct({
  at: Schema.Finite,
  source: Schema.String,
  level: Log.fields.level,
  text: Schema.String,
  /** A routine line of a noisy source (the API, the relay, the host, a client's rendering): only its own tab shows it. */
  quiet: Schema.Boolean,
});
export type Entry = typeof Entry.Type;

/** A server as the API last showed it, and when it last swapped a bundle in. */
export const Instance = Schema.Struct({ status: InstanceStatus, swappedAt: Schema.NullOr(Schema.Finite) });
export type Instance = typeof Instance.Type;

/** The last swap any server reported: of which bundle, on which server, whether it was its first start, and who stayed. */
export const Swap = Schema.Struct({
  server: Schema.String,
  bundle: Schema.String,
  revision: Schema.String,
  first: Schema.Boolean,
  players: Schema.Int,
  at: Schema.Finite,
});

/**
 * Where the stack is: planning a change of the project, applying the plan, or at rest. `count` is how many plans there
 * were this session, `at` when the last one came.
 */
export const Cycle = Schema.Struct({
  phase: Schema.Literals(["idle", "planning", "applying"]),
  count: Schema.Int,
  at: Schema.NullOr(Schema.Finite),
});
export type Cycle = typeof Cycle.Type;

export const DevState = Schema.Struct({
  session: Schema.NullOr(Session),
  /** The stack's resources by id, each with what the newest plan does to it and where applying left it. */
  resources: Schema.Record(Schema.String, StackResource),
  cycle: Cycle,
  instances: Schema.Record(Schema.String, Instance),
  swap: Schema.NullOr(Swap),
  /** Each client a key started, by name: starting (and then playing) until it exited. */
  clients: Schema.Record(Schema.String, Schema.Struct({ state: ClientStatus.fields.state, at: Schema.Finite })),
  log: Schema.Array(Entry),
  /** Errors per source since the session started, so a source whose tab is not shown still says it has some. */
  errors: Schema.Record(Schema.String, Schema.Int),
});
export type DevState = typeof DevState.Type;

export const empty: DevState = {
  session: null,
  resources: {},
  cycle: { phase: "idle", count: 0, at: null },
  instances: {},
  swap: null,
  clients: {},
  log: [],
  errors: {},
};

/** The most log lines the state keeps; the servers' own logs on disk keep the rest. */
export const keep = 3000;

/** `text` as entries of `from`, a line each. */
const entries = (from: string, severity: Log["level"], text: string, at: number, quiet: boolean): ReadonlyArray<Entry> =>
  Array.map(Array.filter(String.split(text, /\r?\n/u), (line) => String.trim(line) !== ""), (line) => ({ at, source: from, level: severity, text: String.trimEnd(line), quiet }));

/** Adds lines to the log, the oldest going past `keep`, and counts their errors. */
export const record = ({ state, added }: { readonly state: DevState; readonly added: ReadonlyArray<Entry> }): DevState => {
  if (added.length === 0) return state;
  const errors = { ...state.errors };
  for (const entry of added) if (entry.level === "error") errors[entry.source] = (errors[entry.source] ?? 0) + 1;
  const log = [...state.log, ...added];
  return { ...state, log: log.length > keep ? log.slice(log.length - keep) : log, errors };
};

/** `state` with `event`, which came at `at`, taken in. */
export const apply = ({ state, event, at }: { readonly state: DevState; readonly event: DevEvent; readonly at: number }): DevState => {
  const next = fold(state, event, at);
  const told = describe(event);
  if (Option.isNone(told) || event._tag === "Session") return next;
  return record({ state: next, added: entries(source(event), level(event), told.value, at, !shows("default")(event)) });
};

/** Whether `status` is where a resource stays until the next plan changes it. */
const settledStatus = (status: StackResource["status"]) =>
  status === "created" || status === "updated" || status === "adopted" || status === "replaced" || status === "deleted" || status === "orphaned" || status === "failed";

/** Whether the plan's every change is done: each resource it changes has settled. */
const applied = (resources: DevState["resources"]) =>
  Array.every(Record.values(resources), ({ action, status }) => action === null || action === "noop" || settledStatus(status));

/** The stack's `event` taken in: a new plan starts over what is planned, and the plan ends when its changes are done. */
const folded = (state: DevState, event: StackEvent, at: number): DevState => {
  if (event.type === "plan.phase" && event.phase === "computing-plan") {
    // What the last plan said of each resource goes; where applying left it stays, as it is where it is.
    const resources = Record.map(state.resources, (each): StackResource => ({ ...each, action: null, notes: [] }));
    return { ...state, resources, cycle: { phase: "planning", count: state.cycle.count + 1, at } };
  }
  const resources = foldResources(state.resources, event);
  if (event.type === "plan.phase") {
    return event.phase === "plan-ready" ? { ...state, resources, cycle: { ...state.cycle, phase: applied(resources) ? "idle" : "applying" } } : { ...state, resources };
  }
  const phase = state.cycle.phase === "planning" ? "planning" : applied(resources) ? "idle" : "applying";
  return { ...state, resources, cycle: { ...state.cycle, phase } };
};

const fold = (state: DevState, event: DevEvent, at: number): DevState => {
  switch (event._tag) {
    case "Session":
      return { ...state, session: event };
    case "Stack":
      return folded(state, event.event, at);
    case "InstanceStatus": {
      const before = state.instances[event.name];
      const swapped = before !== undefined && event.bundles.length > 0 && Array.join(before.status.bundles, ",") !== Array.join(event.bundles, ",");
      return { ...state, instances: { ...state.instances, [event.name]: { status: event, swappedAt: swapped ? at : (before?.swappedAt ?? null) } } };
    }
    case "ClientStatus":
      return { ...state, clients: { ...state.clients, [event.name]: { state: event.state, at } } };
    case "Swapped": {
      const instance = state.instances[event.server];
      return {
        ...state,
        instances: instance === undefined ? state.instances : { ...state.instances, [event.server]: { ...instance, swappedAt: at } },
        swap: { server: event.server, bundle: event.bundle, revision: event.revision, first: event.first, players: event.players, at },
      };
    }
    case "Log":
      return state;
  }
};

/** A part's state as the view marks it. */
export type Shown = "ready" | "starting" | "sleeping" | "stopping" | "failed" | "off";

/** A server's phase as the view names it. */
export const shown = (status: InstanceStatus): Shown => {
  switch (status.phase) {
    case "Ready":
      return "ready";
    case "Pending":
    case "Starting":
    case "Joined":
      return "starting";
    case "Stopped":
      return "sleeping";
    case "Failed":
      return "failed";
    default:
      return "stopping";
  }
};

/** A resource's state as the view marks it: where applying left it, else what its plan is about to do. */
export const resourceShown = ({ action, status }: StackResource): Shown => {
  switch (status) {
    case "failed":
      return "failed";
    case "pending":
    case "creating":
    case "updating":
    case "adopting":
    case "replacing":
      return "starting";
    case "deleting":
    case "orphaning":
      return "stopping";
    case "deleted":
    case "orphaned":
      return "off";
    case "created":
    case "updated":
    case "adopted":
    case "replaced":
      return "ready";
    case null:
      return action === null || action === "noop" ? "ready" : action === "delete" || action === "orphaned" ? "stopping" : "starting";
  }
};

/** The stack's resources by id. */
export const resourcesOf = (state: DevState): ReadonlyArray<StackResource> => listed(state.resources);

/** The resources whose newest plan changes them, which is what a change of the project did. */
export const changed = (state: DevState): ReadonlyArray<StackResource> => Array.filter(resourcesOf(state), ({ action }) => action !== null && action !== "noop");

/** The resources that failed to change. */
export const failedResources = (state: DevState): ReadonlyArray<StackResource> => Array.filter(resourcesOf(state), ({ status }) => status === "failed");

/** The clients a key started that still run, by name. */
export const runningClients = (state: DevState): ReadonlyArray<string> => Array.filter(Record.keys(state.clients), (name) => state.clients[name]?.state === "Starting");

/** Every player on the servers. */
export const players = (state: DevState) => Array.reduce(Record.values(state.instances), 0, (sum, { status }) => sum + status.players);

/** Where players join: the stack's network at the slot's relay, once both are known. */
export const joinOf = (state: DevState): Option.Option<string> =>
  Option.flatMapNullishOr(Option.fromNullishOr(state.session), (session) => (session.joins === undefined || session.network === undefined ? undefined : `${session.network}.${session.joins}`));

/** The servers players play on, ready. */
export const readyServers = (state: DevState): ReadonlyArray<string> =>
  Array.filter(Record.keys(state.instances), (name) => state.instances[name]?.status.phase === "Ready");

/** A line of guidance: what it tells (`done`), asks for (`todo`), or warns of (`failed`), with code-like parts marked. */
export interface Step {
  readonly tone: "done" | "todo" | "failed" | "waiting";
  readonly parts: ReadonlyArray<{ readonly text: string; readonly code?: boolean }>;
}

const step = (tone: Step["tone"], ...parts: ReadonlyArray<string | { readonly code: string }>): Step => ({
  tone,
  parts: Array.map(parts, (part) => (typeof part === "string" ? { text: part } : { text: part.code, code: true })),
});

/** The newest of the changes the stack applies, as a phrase: `2 changes`. */
const changesOf = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;

/**
 * What a person does now, from the state: at most three steps, the most pressing first. `entry` is the file of the
 * game to edit (`src/game.ts`).
 */
export const next = ({ state, ...context }: { readonly state: DevState; readonly entry: Option.Option<string> }): ReadonlyArray<Step> => {
  const edit = Option.getOrElse(context.entry, () => "src/");
  const broken = failedResources(state);
  const [first] = broken;
  if (first !== undefined) {
    const said = Option.getOrElse(Array.last(first.notes), () => "Its lines are in the stack's log.");
    return [
      step("failed", `${first.id} failed${broken.length > 1 ? `, and ${broken.length - 1} more` : ""}. The servers keep what they run, players stay.`),
      step("failed", said),
      step("todo", "Fix it and save: the stack plans again on every save; e opens the editor."),
    ];
  }
  const failed = Array.findFirst(Record.values(state.instances), ({ status }) => status.phase === "Failed");
  if (Option.isSome(failed)) {
    const { status } = failed.value;
    return [
      step("failed", `${status.name} failed${status.reason === undefined ? "" : `: ${status.reason}`}.`),
      step("todo", `Its log is under ←→ (${status.name}).`),
    ];
  }
  const join = joinOf(state);
  if (state.session === null || Option.isNone(join)) return [step("waiting", "Setting up: the local API, the relay and the stack…")];
  if (state.cycle.phase !== "idle") {
    const count = changed(state).length;
    return [step("waiting", state.cycle.phase === "planning" ? "Planning the stack…" : `Applying ${changesOf(count)} to the stack…`)];
  }
  const ready = readyServers(state);
  const sleeping = Array.filter(Record.values(state.instances), ({ status }) => status.phase === "Stopped");
  if (ready.length === 0) {
    if (sleeping.length > 0) {
      return [
        step("todo", "Join ", { code: join.value }, " in Minecraft (Multiplayer → Direct Connection), or press c for a client."),
        step("done", `${Array.join(Array.map(sleeping, ({ status }) => status.name), ", ")} sleeps; a login wakes it.`),
      ];
    }
    return [step("waiting", state.cycle.count === 0 ? "Waiting for the stack's first plan…" : "Starting the servers: the first start downloads them and takes a minute.")];
  }
  if (players(state) === 0 && state.swap === null) {
    return [
      step("todo", "Join ", { code: join.value }, " in Minecraft (Multiplayer → Direct Connection), or press c for a client."),
      step("todo", "Edit ", { code: edit }, " and save: it swaps in, players stay connected."),
    ];
  }
  const swap = state.swap;
  if (swap === null) {
    return [
      step("done", `${Array.join(ready, ", ")} ${ready.length === 1 ? "runs" : "run"} your game.`),
      step("todo", "Edit ", { code: edit }, " and save: it swaps in, players stay connected."),
    ];
  }
  const stayed = swap.players === 0 ? "" : `, ${swap.players} ${swap.players === 1 ? "player" : "players"} stayed`;
  return [
    step("done", swap.first ? `Started ${swap.bundle} ${swap.revision} on ${swap.server}.` : `Swapped ${swap.bundle} ${swap.revision} into ${swap.server}${stayed}.`),
    step("todo", "Keep editing ", { code: edit }, "; every save swaps in."),
    step("todo", "Put it online with ", { code: "mk deploy" }, "."),
  ];
};
