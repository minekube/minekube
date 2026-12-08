/**
 * What to run next, from where a person stands: logged in or not, their networks, the project here and the projects
 * `mk` created. One command each, never a chain, at most four. Gathering the state is cheap and never fails a command:
 * what `mk` cannot find out it leaves out.
 */
import { Array, Console, Duration, Effect, FileSystem, Option, Path, Record, Schema, String } from "effect";
import { localApi } from "@minekube/alchemy/DevSlot";
import { accountApi, client, readSessions } from "./account.ts";
import { Output, spaces, styles, width } from "./output.ts";
import * as Project from "./project.ts";
import { missingParts, type Part } from "./parts.ts";
import { platformsIn } from "./stack-edit.ts";
import { isInside, knownProjects, places, tilde } from "./scaffold.ts";

/** A command to run next, and what it does. */
export interface Step {
  readonly command: string;
  readonly does: string;
}

/** Where a person stands, as far as `mk` could find out. */
export interface State {
  readonly api: string;
  /** The account logged in at `api`. */
  readonly account: Option.Option<string>;
  /** The networks the account owns; none when unknown. */
  readonly networks: Option.Option<ReadonlyArray<string>>;
  /** The domain the API's networks are under, `<network>.<domain>`. */
  readonly domain: Option.Option<string>;
  /** Where players get a login code. */
  readonly hub: Option.Option<string>;
  /** The project in the current folder, with the parts its stack lacks. */
  readonly project: Option.Option<{ readonly directory: string; readonly missing: ReadonlyArray<Part> }>;
  /** Other projects `mk` created, newest first, as a person reads their paths. */
  readonly projects: ReadonlyArray<string>;
  /** Whether the local API runs, as `mk dev` starts it. */
  readonly localStack: boolean;
}

/** Whether players reach networks under `domain` from elsewhere: not the local API's. */
const public_ = (domain: Option.Option<string>) => Option.exists(domain, (at) => at !== "localhost" && !String.endsWith(".localhost")(at));

const create: Step = { command: "mk dev --init <folder>", does: "Create a game and play it on this machine" };
const login: Step = { command: "mk login", does: "Log in with your Minecraft account" };

/** The steps for a project: play it here, then put it online. */
const forProject = (state: State): ReadonlyArray<Step> => {
  const networks = Option.getOrElse(state.networks, (): ReadonlyArray<string> => []);
  return [
    { command: "mk dev", does: state.localStack ? "Build it and swap it in on every save" : "Build it and play it on this machine" },
    ...(Option.isNone(state.account)
      ? [login]
      : networks.length === 0
      ? [{ command: "mk network create <name>", does: `Create the network players join${public_(state.domain) ? ` at <name>.${Option.getOrElse(state.domain, () => "")}` : ""}` }]
      : [{ command: "mk deploy", does: `Put it online: the stack's stage names the network (${networks[0]})` }]),
  ];
};

/** What to do after `mk login`, or in a bare `mk`. */
export const statusSteps = (state: State): ReadonlyArray<Step> => {
  if (Option.isSome(state.project)) return forProject(state);
  const open = Array.map(Array.take(state.projects, 2), (directory): Step => ({ command: `mk dev ${directory}`, does: "Open this project again" }));
  if (Option.isNone(state.account)) return Array.take([login, ...open, create], 4);
  const networks = Option.getOrElse(state.networks, (): ReadonlyArray<string> => []);
  return Array.take([
    ...(networks.length === 0 && Option.isSome(state.networks) ? [{ command: "mk network create <name>", does: "Create the network your games go online in" }] : []),
    ...open,
    create,
  ], 4);
};

/** What to do once `name` is created: a game for it, and putting it online. */
export const afterNetworkCreate = (name: string): ReadonlyArray<Step> => [
  { command: `mk init --network ${name}`, does: `Create a game that deploys to ${name}` },
  { command: "mk deploy", does: "In the game's folder: put it online" },
];

/** What to do in a project just created in `directory`, seen from `cwd`. */
export const afterInit = (given: { readonly directory: string; readonly cwd: string; readonly home: string }): ReadonlyArray<Step> => [
  {
    command: given.directory === given.cwd ? "mk dev" : `mk dev ${isInside({ file: given.directory, folder: given.cwd }) ? String.slice(String.replace(/[\\/]+$/, "")(given.cwd).length + 1)(given.directory) : tilde({ file: given.directory, home: given.home })}`,
    does: "Build it and play it on this machine",
  },
];

/** The domain the networks of `api` are under, if it says so in time. */
export const networkDomain = (api: string) =>
  Effect.flatMap(client(api), (minekube) => minekube.session.hub()).pipe(
    Effect.timeout(Duration.seconds(3)),
    Effect.map(({ domain }) => Option.fromUndefinedOr(domain)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

/** At most this long for each thing `mk` asks the API for a status. */
const patience = Duration.seconds(3);

/** Where a person stands at `api`; what fails or takes too long is left out. */
export const gather = Effect.fn("gather")(function* (api: string) {
  const sessions = yield* readSessions.pipe(Effect.orElseSucceed(() => ({})));
  const session: Option.Option<{ readonly account: { readonly name: string } }> = Record.get(sessions, api);
  const account = Option.map(session, ({ account: { name } }) => name);
  const quick = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.timeout(patience), Effect.option);
  const networks = Option.isSome(account) ? yield* quick(Effect.flatMap(accountApi(api), (minekube) => minekube.account.networks())) : Option.none();
  const hub = yield* quick(Effect.flatMap(client(api), (minekube) => minekube.session.hub()));
  const where = yield* places;
  const isHere = yield* Project.isProject(where.cwd);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stack = isHere ? yield* fs.readFileString(path.join(where.cwd, Project.stackFile)).pipe(Effect.orElseSucceed(() => "")) : "";
  const missing = isHere ? missingParts(platformsIn(stack)) : [];
  const projects = yield* knownProjects.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const local = yield* localApi.pipe(Effect.orElseSucceed(() => ""));
  const localHub = local === "" ? Option.none() : yield* Effect.flatMap(client(local), (minekube) => minekube.session.hub()).pipe(Effect.timeout("500 millis"), Effect.option);
  const localStack = Option.isSome(localHub);
  return {
    api,
    account,
    networks,
    domain: Option.flatMapNullishOr(hub, ({ domain }) => domain),
    hub: Option.flatMapNullishOr(hub, ({ address }) => address),
    project: isHere ? Option.some({ directory: where.cwd, missing: missing }) : Option.none(),
    projects: Array.map(Array.filter(projects, (directory) => directory !== where.cwd), (directory) => tilde({ file: directory, home: where.home })),
    localStack,
  } satisfies State;
});

/** `steps` under a `Next:` heading, the commands aligned; nothing for none. */
export const nextLines = ({ steps, color }: { readonly steps: ReadonlyArray<Step>; readonly color: boolean }): ReadonlyArray<string> => {
  if (steps.length === 0) return [];
  const style = styles(color);
  const column = Math.max(...Array.map(steps, ({ command }) => width(command)));
  return ["", style.bold("Next:"), ...Array.map(steps, ({ command, does }) => `  ${style.cyan(command)}${spaces(column - width(command) + 3)}${does}`)];
};

/** Prints `steps` for this run's audience. */
export const printNext = Effect.fn("printNext")(function* (steps: ReadonlyArray<Step>) {
  const output = yield* Output;
  for (const line of nextLines({ steps, color: output.color })) yield* Console.log(line);
});

/** The steps as `--json` holds them, under `next`. */
export const StepsJson = Schema.Array(Schema.Struct({ command: Schema.String, does: Schema.String }));
