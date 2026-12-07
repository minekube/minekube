/**
 * What a `mk dev` session is, folded from its events: the bundles and their newest builds, each server and fixed
 * instance with its state and the revision it runs, the last swap and deploy, and the log. Pure and Schema-typed, so
 * the full-screen view (`dev-tui/`) keeps it as its Model and a test folds events without any terminal.
 *
 * `next` says what a person does now, from the same state: join, edit and save, deploy, or fix what failed.
 */
import { Array, Option, Record, Schema, String } from "effect";
import { DeployProgress } from "./deploy-progress.ts";
import { ClientStatus, describe, DevServer, devServerSource, InstanceStatus, level, Log, revision, ServerStatus, Session, shows, source, type DevEvent } from "./dev-events.ts";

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

const Built = Schema.TaggedStruct("Built", { bytes: Schema.Int, duration: Schema.Finite, sha256: Schema.String });
const Pending = Schema.TaggedStruct("Pending", {});
const Broken = Schema.TaggedStruct("Broken", {
  /** What went wrong, as the build or the install said it: Vite's first error line, or the install's reason. */
  reason: Schema.String,
});

/** A bundle of the project and its newest build. */
export const Bundle = Schema.Struct({
  name: Schema.String,
  platform: Schema.String,
  at: Schema.Finite,
  /** `Pending` until its first build ends. */
  outcome: Schema.Union([Pending, Built, Broken]),
  /** The newest build that worked, which the servers keep while a newer one is broken. */
  good: Schema.NullOr(Schema.String),
});
export type Bundle = typeof Bundle.Type;

/** A fixed instance as the API last showed it, and when it last swapped a bundle in. */
export const Instance = Schema.Struct({ status: InstanceStatus, swappedAt: Schema.NullOr(Schema.Finite) });
export type Instance = typeof Instance.Type;

/** The last swap any server reported: of which bundle, on which server, whether it was its first start, how fast, and who stayed. */
export const Swap = Schema.Struct({
  server: Schema.String,
  bundle: Schema.String,
  revision: Schema.String,
  first: Schema.Boolean,
  millis: Schema.NullOr(Schema.Int),
  players: Schema.Int,
  at: Schema.Finite,
});

export const DevState = Schema.Struct({
  session: Schema.NullOr(Session),
  bundles: Schema.Array(Bundle),
  instances: Schema.Record(Schema.String, Instance),
  servers: Schema.Record(Schema.String, ServerStatus),
  /** When the dev server (whose log mk dev follows) last swapped a bundle in. */
  serverSwappedAt: Schema.NullOr(Schema.Finite),
  swap: Schema.NullOr(Swap),
  deployed: Schema.NullOr(Schema.Struct({ revision: Schema.String, at: Schema.Finite })),
  /** The last deploy or rollback a key started: its newest step of each kind, in the order they came. */
  release: Schema.NullOr(Schema.Struct({ target: Schema.String, steps: Schema.Array(DeployProgress) })),
  /** Each client a key started, by name: starting (and then playing) until it exited. */
  clients: Schema.Record(Schema.String, Schema.Struct({ state: ClientStatus.fields.state, at: Schema.Finite })),
  log: Schema.Array(Entry),
  /** Errors per source since the session started, so a source whose tab is not shown still says it has some. */
  errors: Schema.Record(Schema.String, Schema.Int),
});
export type DevState = typeof DevState.Type;

export const empty: DevState = {
  session: null,
  bundles: [],
  instances: {},
  servers: {},
  serverSwappedAt: null,
  swap: null,
  deployed: null,
  release: null,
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

/** The error Vite printed just before `at`, for a build that failed: the newest error line of the build, if any. */
const lastBuildError = (log: ReadonlyArray<Entry>, at: number): Option.Option<string> =>
  Array.findLast(log, (entry) => entry.source === "build" && entry.level === "error" && at - entry.at < 10_000).pipe(Option.map((entry) => entry.text));

/** `state` with `event`, which came at `at`, taken in. */
export const apply = ({ state, event, at }: { readonly state: DevState; readonly event: DevEvent; readonly at: number }): DevState => {
  const next = fold(state, event, at);
  const told = describe(event);
  if (Option.isNone(told) || event._tag === "Session") return next;
  return record({ state: next, added: entries(source(event), level(event), told.value, at, !shows("default")(event)) });
};

const fold = (state: DevState, event: DevEvent, at: number): DevState => {
  switch (event._tag) {
    case "Session": {
      // Each bundle the session names, keeping the builds of those it named before.
      const bundles = Array.map(event.bundles, ({ name, platform }) =>
        Option.getOrElse(Array.findFirst(state.bundles, (bundle) => bundle.name === name), (): Bundle => pending(name, platform))
      );
      return { ...state, session: event, bundles };
    }
    case "Installed":
      return withBundle(state, event.name, event.platform, (bundle) => ({
        ...bundle,
        at,
        outcome: { _tag: "Built", bytes: event.bytes, duration: event.duration, sha256: event.sha256 },
        good: event.sha256,
      }));
    case "BuildFailed":
      return withBundle(state, event.name, "", (bundle) => ({
        ...bundle,
        at,
        outcome: { _tag: "Broken", reason: Option.getOrElse(lastBuildError(state.log, at), () => "the build failed; its error is in the Build log") },
      }));
    case "InstallFailed":
      return withBundle(state, event.name, "", (bundle) => ({ ...bundle, at, outcome: { _tag: "Broken", reason: `install failed: ${event.reason}` } }));
    case "Deployed":
      return { ...state, deployed: { revision: event.revision, at } };
    case "DeployProgress": {
      // A build or a rollback starts a new one; a step of a kind it had (the rollout, again and again) replaces it.
      const fresh = state.release === null || event.step === "built" || event.step === "rolledBack" || ended(state.release);
      const steps = fresh ? [] : Array.filter(state.release?.steps ?? [], (step) => step.step !== event.step);
      return { ...state, release: { target: event.target, steps: [...steps, event] } };
    }
    case "InstanceStatus": {
      const before = state.instances[event.name];
      const swapped = before !== undefined && event.bundles.length > 0 && Array.join(before.status.bundles, ",") !== Array.join(event.bundles, ",");
      return { ...state, instances: { ...state.instances, [event.name]: { status: event, swappedAt: swapped ? at : (before?.swappedAt ?? null) } } };
    }
    case "ServerStatus":
      return { ...state, servers: { ...state.servers, [event.name]: event } };
    case "ClientStatus":
      return { ...state, clients: { ...state.clients, [event.name]: { state: event.state, at } } };
    case "Swapped": {
      const instance = state.instances[event.server];
      return {
        ...state,
        serverSwappedAt: instance === undefined ? at : state.serverSwappedAt,
        instances: instance === undefined ? state.instances : { ...state.instances, [event.server]: { ...instance, swappedAt: at } },
        swap: { server: event.server, bundle: event.bundle, revision: event.revision, first: event.first, millis: event.millis ?? null, players: event.players, at },
        // A deploy that failed is old news once the next save swapped in.
        release: state.release !== null && Array.some(state.release.steps, (step) => step.step === "failed") ? null : state.release,
      };
    }
    default:
      return state;
  }
};

/** Whether the deploy or rollback `release` is over: online, or failed. */
export const ended = (release: { readonly steps: ReadonlyArray<DeployProgress> }) => Array.some(release.steps, (step) => step.step === "done" || step.step === "failed");

/** A bundle before its first build. */
const pending = (name: string, platform: string): Bundle => ({ name, platform, at: 0, outcome: { _tag: "Pending" }, good: null });

/** `state` with the bundle `name` changed by `f`; one the session did not name yet is added. */
const withBundle = (state: DevState, name: string, platform: string, f: (bundle: Bundle) => Bundle): DevState => {
  if (!Array.some(state.bundles, (bundle) => bundle.name === name)) return { ...state, bundles: [...state.bundles, f(pending(name, platform))] };
  return { ...state, bundles: Array.map(state.bundles, (bundle) => (bundle.name === name ? f(bundle) : bundle)) };
};

/** Whether the bundle has built yet, or failed to. */
export const built = (bundle: Bundle) => bundle.outcome._tag !== "Pending";

/** A part's state as the view marks it. */
export type Shown = "ready" | "starting" | "sleeping" | "stopping" | "failed" | "off";

/** An instance's phase as the view names it. */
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

/** The clients a key started that still run, by name. */
export const runningClients = (state: DevState): ReadonlyArray<string> => Array.filter(Record.keys(state.clients), (name) => state.clients[name]?.state === "Starting");

/** Every player on the instances and dev servers. */
export const players = (state: DevState) =>
  Array.reduce(Record.values(state.instances), 0, (sum, { status }) => sum + status.players) +
  Array.reduce(Record.values(state.servers), 0, (sum, server) => sum + server.players);

/** Whether `sha256` is the newest build of a bundle. */
export const isLatest = ({ state, sha256 }: { readonly state: DevState; readonly sha256: string }) => Array.some(state.bundles, (bundle) => bundle.good === sha256);

/** The SHA-256 of the newest build of a bundle of `platform`. */
export const latest = ({ state, platform }: { readonly state: DevState; readonly platform: string }): Option.Option<string> =>
  Array.findFirst(state.bundles, (bundle) => bundle.platform === platform && bundle.good !== null).pipe(Option.flatMap((bundle) => Option.fromNullishOr(bundle.good)));

/** Where players join: the slot's relay, else the first dev server. */
export const joinOf = (state: DevState): Option.Option<string> =>
  Option.fromNullishOr(state.session).pipe(Option.flatMap((session) => Option.orElse(Option.fromUndefinedOr(session.joins), () => Option.map(Array.head(session.servers), (server: DevServer) => server.address))));

/** The servers players play on, ready: the fixed instances that are, and the dev servers that answer. */
export const readyServers = (state: DevState): ReadonlyArray<string> => [
  ...Array.filter(Record.keys(state.instances), (name) => state.instances[name]?.status.phase === "Ready"),
  ...Array.filter(Record.keys(state.servers), (name) => state.servers[name]?.up === true),
];

/** A line of guidance: what it tells (`done`), asks for (`todo`), or warns of (`failed`), with code-like parts marked. */
export interface Step {
  readonly tone: "done" | "todo" | "failed" | "waiting";
  readonly parts: ReadonlyArray<{ readonly text: string; readonly code?: boolean }>;
}

const step = (tone: Step["tone"], ...parts: ReadonlyArray<string | { readonly code: string }>): Step => ({
  tone,
  parts: Array.map(parts, (part) => (typeof part === "string" ? { text: part } : { text: part.code, code: true })),
});

/**
 * What a person does now, from the state: at most three steps, the most pressing first. `entry` is the file of the
 * game to edit (`src/game.ts`), and `deployed` where a deploy of this session put it online, if one did.
 */
export const next = ({ state, ...context }: { readonly state: DevState; readonly entry: Option.Option<string> }): ReadonlyArray<Step> => {
  const edit = Option.getOrElse(context.entry, () => "src/");
  const broken = Array.findFirst(state.bundles, (bundle) => built(bundle) && bundle.outcome._tag === "Broken");
  if (Option.isSome(broken) && broken.value.outcome._tag === "Broken") {
    const keeps = broken.value.good === null ? "The servers run no build of it yet." : `The servers keep running ${revision(broken.value.good)}, players stay.`;
    return [
      step("failed", `${broken.value.name} did not build. ${keeps}`),
      step("failed", broken.value.outcome.reason),
      step("todo", "Fix it and save; e opens the editor."),
    ];
  }
  const release = state.release;
  if (release !== null && !Array.some(release.steps, (each) => each.step === "done")) {
    const shown = Array.map(release.steps, (each) => step(each.step === "failed" ? "failed" : each.step === "rollout" ? "waiting" : "done", each.text));
    const last = Array.last(release.steps);
    const after = Option.isSome(last) && last.value.step === "failed"
      ? [step("todo", "Its lines are under ←→ (deploy); d deploys again.")]
      : Option.isSome(last) && last.value.step !== "rollout" ? [step("waiting", `${last.value.step === "built" ? "Deploying" : "Swapping it in"} to ${release.target}…`)] : [];
    return Array.takeRight([...shown, ...after], 3);
  }
  const failed = Array.findFirst(Record.values(state.instances), ({ status }) => status.phase === "Failed");
  if (Option.isSome(failed)) {
    const { status } = failed.value;
    return [
      step("failed", `${status.name} failed${status.reason === undefined ? "" : `: ${status.reason}`}.`),
      step("todo", `Its log is under ←→ (${status.name}); r restarts it.`),
    ];
  }
  const join = joinOf(state);
  if (state.session === null || Option.isNone(join)) return [step("waiting", "Setting up: the types, the local API, the relay and the servers…")];
  const ready = readyServers(state);
  const sleeping = Array.filter(Record.values(state.instances), ({ status }) => status.phase === "Stopped");
  if (ready.length === 0) {
    if (sleeping.length > 0) {
      return [
        step("todo", "Join ", { code: join.value }, " in Minecraft (Multiplayer → Direct Connection), or press c for a client."),
        step("done", `${Array.join(Array.map(sleeping, ({ status }) => status.name), ", ")} sleeps; a login wakes it.`),
      ];
    }
    const building = Array.some(state.bundles, (bundle) => !built(bundle));
    return [step("waiting", building ? "Building the bundles and starting the servers…" : "Starting the servers: the first start downloads them and takes a minute.")];
  }
  const live = Option.flatMap(Option.fromNullishOr(state.release), (release) => Array.findFirst(release.steps, (each) => each.step === "done"));
  const online = Option.flatMap(live, (done) =>
    Option.map(Option.fromUndefinedOr(done.joins), (where) => step("done", "Online at ", { code: where }, done.version === undefined ? "." : ` as version ${done.version}.`)));
  if (players(state) === 0 && state.swap === null) {
    return [
      step("todo", "Join ", { code: join.value }, " in Minecraft (Multiplayer → Direct Connection), or press c for a client."),
      step("todo", "Edit ", { code: edit }, " and save: it swaps in, players stay connected."),
      ...Option.toArray(online),
    ];
  }
  const swap = state.swap;
  if (swap === null) {
    return [
      step("done", `${Array.join(ready, ", ")} ${ready.length === 1 ? "runs" : "run"} your game.`),
      step("todo", "Edit ", { code: edit }, " and save: it swaps in, players stay connected."),
      ...Option.toArray(online),
    ];
  }
  const timing = swap.millis === null ? "" : ` in ${swap.millis} ms`;
  const stayed = swap.players === 0 ? "" : `, ${swap.players} ${swap.players === 1 ? "player" : "players"} stayed`;
  const where = swap.server === devServerSource ? "the dev server" : swap.server;
  return [
    step("done", swap.first ? `Started ${swap.bundle} ${swap.revision} on ${where}.` : `Swapped ${swap.bundle} ${swap.revision} into ${where}${timing}${stayed}.`),
    Option.isSome(online) ? online.value : step("todo", "Press d to put it online (", { code: "mk deploy" }, ")."),
    step("todo", "Keep editing ", { code: edit }, "; every save swaps in."),
  ];
};
