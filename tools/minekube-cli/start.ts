/**
 * The first hour: from `mk login` or a bare `mk` to joining your own game with a few presses of Enter. A person at a
 * terminal picks what to do next from a menu; an agent or a pipe gets the status and the next commands as text.
 */
import { joinAddress } from "./addresses.ts";
import { Array, Console, Effect, FileSystem, Option, Path, Schema } from "effect";
import { CliError, Prompt } from "effect/cli";
import { accountApi } from "./account.ts";
import { commandApi } from "./apis.ts";
import { develop } from "./dev.ts";
import { createProject } from "./init.ts";
import { addPart } from "./add.ts";
import type { Part } from "./parts.ts";
import { logIn } from "./login.ts";
import { Output, spaces, styles } from "./output.ts";
import { gather, printNext, type State, statusSteps, StepsJson } from "./next.ts";
import { askForProject, expand, folderAt, places, projectName, suggestion, tilde } from "./scaffold.ts";

/** Whether `directory` holds a project. */
const hasProject = Effect.fn("hasProject")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* Effect.filter(["vite.config.ts", "vite.config.mts"], (file) => fs.exists(path.join(directory, file)).pipe(Effect.orElseSucceed(() => false)));
  return found.length > 0;
});

/**
 * The network a new game `name` deploys to: the account's only one, the one named like the game, one a person picks,
 * else a new one named like the game. None without a login, or when the API refuses; the game works locally anyway.
 */
const networkFor = Effect.fn("networkFor")(function* (name: string, api: string) {
  const minekube = yield* accountApi(api).pipe(Effect.option);
  if (Option.isNone(minekube)) return Option.none<string>();
  const owned = yield* minekube.value.account.networks().pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  if (owned.length === 1 || Array.contains(owned, name)) return Option.some(Array.contains(owned, name) ? name : owned[0]!);
  if (owned.length > 1) {
    const picked = yield* Prompt.Select({ message: "Which network does it go online in?", choices: Array.map(owned, (network) => ({ title: network, value: network })) });
    return Option.some(picked);
  }
  return yield* minekube.value.account.create({ payload: { network: name } }).pipe(
    Effect.tap(({ network }) => Console.log(`Created your network ${network}.`)),
    Effect.map(({ network }) => Option.some(network)),
    Effect.catch((error) => Effect.as(Console.error(`No network ${name} for it yet (${error.message}): mk network create <name> makes one.`), Option.none<string>())),
  );
});

/** Creates a game where a person says, in its network if they have one, and says where it is. */
const createGame = Effect.fn("createGame")(function* (options: { readonly inside: boolean; readonly api: string }) {
  const { name, directory } = yield* askForProject({ inside: options.inside });
  const where = yield* places;
  const output = yield* Output;
  const style = styles(output.color);
  yield* Console.log(style.dim(`→ mk dev --init ${tilde({ file: directory, home: where.home })}`));
  const network = yield* networkFor(name, options.api);
  const created = yield* createProject({ destination: directory, parts: ["game"], paper: Option.none(), velocity: Option.none(), api: Option.none(), network });
  yield* Console.log(`${style.bold("Your project:")} ${tilde({ file: created, home: where.home })}  Open it in your editor, or give it to your coding agent.`);
  return created;
});

/**
 * The project `mk dev` develops: the one in `root`, else, without one, one it creates. `--init` creates it in `root`,
 * which must be empty; a person at a terminal names it and its folder; anyone else gets the command to run.
 */
export const projectFor = Effect.fn("projectFor")(function* (given: { readonly root: string; readonly init: boolean }) {
  const path = yield* Path.Path;
  const root = path.resolve(given.root);
  if (yield* hasProject(root)) return root;
  const where = yield* places;
  const shown = tilde({ file: root, home: where.home });
  if (given.init) {
    const folder = yield* folderAt(root);
    if (folder._tag !== "Empty") {
      return yield* CliError.UserError.make({
        cause: folder._tag === "Unsuitable" ? `${shown} is ${folder.what}. Name a new folder: mk dev --init <folder>` : `${shown} has files. Name a new folder: mk dev --init <folder>`,
      });
    }
    const api = yield* commandApi(Option.none(), { project: Option.none(), fallback: "build" });
    const network = yield* networkFor(projectName(path.basename(root)), api).pipe(Effect.orElseSucceed(() => Option.none<string>()));
    return yield* createProject({ destination: root, parts: ["game"], paper: Option.none(), velocity: Option.none(), api: Option.none(), network });
  }
  const output = yield* Output;
  if (!output.interactive) {
    return yield* CliError.UserError.make({ cause: `No Minekube project in ${shown}. Create one and develop it: mk dev --init <folder>` });
  }
  yield* Console.log(`No Minekube project in ${shown}. Create a game:`);
  const api = yield* commandApi(Option.none(), { project: Option.none(), fallback: "build" });
  return yield* createGame({ inside: true, api });
});

type Choice = "create" | "open" | "add-game" | "add-proxy" | "play" | "login" | "nothing";

/** The menu's title for adding a part the project here lacks. */
const addTitles: { readonly [P in Part]: string } = { game: "Add a game for Paper", proxy: "Add proxy code for your network" };

/** A choice of the menu, with the command it runs, so a person learns the CLI while choosing. */
export interface MenuChoice {
  readonly title: string;
  readonly value: Choice;
  readonly command: Option.Option<string>;
}

/** What a person can do next, from where they stand; `create` is the folder a new game goes to by default. */
export const choices = (given: { readonly state: State; readonly create: string }): ReadonlyArray<MenuChoice> => {
  const { state } = given;
  const open = [...Option.match(state.project, { onNone: () => [], onSome: () => ["."] }), ...state.projects];
  return [
    ...(Option.isNone(state.account) ? [{ title: "Log in", value: "login" as const, command: Option.some("mk login") }] : []),
    { title: "Create a new game", value: "create" as const, command: Option.some(`mk dev --init ${given.create}`) },
    ...Option.match(Array.head(open), {
      onNone: () => [],
      onSome: (first) => [{ title: "Open a project", value: "open" as const, command: Option.some(first === "." ? "mk dev" : `mk dev ${first}`) }],
    }),
    ...Option.match(state.project, {
      onNone: () => [],
      onSome: ({ missing }) =>
        Array.map(missing, (part): MenuChoice => ({ title: addTitles[part], value: part === "game" ? "add-game" : "add-proxy", command: Option.some(`mk add ${part}`) })),
    }),
    { title: "Play", value: "play" as const, command: Option.orElse(state.hub, () => Option.some("mk dev")) },
    { title: "Nothing now", value: "nothing" as const, command: Option.none() },
  ];
};

/**
 * The menu's lines: each title, then its command dimmed in a column of its own, as long as the terminal is at least 60
 * columns wide and the line fits; else the title alone, never wrapped.
 */
export const menuTitles = (given: { readonly choices: ReadonlyArray<MenuChoice>; readonly columns: number; readonly color: boolean }) => {
  const dim = styles(given.color).dim;
  // The prompt underlines the highlighted title: only the words, not the column after them.
  const end = given.color ? "\u001b[24m" : "";
  const column = Math.max(...Array.map(given.choices, ({ title }) => title.length)) + 3;
  return Array.map(given.choices, ({ title, value, command }) => ({
    value,
    title: Option.match(command, {
      onNone: () => title,
      // The prompt puts 4 columns before a title.
      onSome: (text) => (given.columns >= 60 && 4 + column + text.length <= given.columns ? `${title}${end}${spaces(column - title.length)}${dim(text)}` : title),
    }),
  }));
};

/** Asks which of `choices` to do. */
const ask = Effect.fn("ask")(function* (options: ReadonlyArray<MenuChoice>) {
  const output = yield* Output;
  return yield* Prompt.Select({ message: "What do you want to do next?", choices: menuTitles({ choices: options, columns: output.width, color: output.color }) });
});

/** The addresses to join, as lines. */
const playLines = (state: State) => [
  ...Option.match(state.hub, { onNone: () => [], onSome: (hub) => [`Minekube's hub: ${hub}`] }),
  ...Array.map(Option.getOrElse(state.networks, (): ReadonlyArray<string> => []), (network) => `${network}: ${joinAddress({ network, domain: state.domain, api: state.api })}`),
  ...(state.localStack ? ["Your games on this machine: the address mk dev printed"] : ["Your games on this machine: run mk dev, then join the address it prints"]),
];

const devDefaults = { server: Option.none<string>(), minestom: Option.none<string>(), proxy: Option.none<string>(), replaceInstances: false, eula: false, slot: Option.none<number>() };

/** The menu of what to do next, for a person at a terminal, and doing it. */
export const menu = Effect.fn("menu")(function* (api: string) {
  const where = yield* places;
  const style = styles((yield* Output).color);
  const ran = (command: string) => Console.log(style.dim(`→ ${command}`));
  const create = yield* suggestion({ inside: false });
  const createAt = tilde({ file: create.directory, home: where.home });
  let state = yield* gather(api);
  let choice = yield* ask(choices({ state, create: createAt }));
  if (choice === "login") {
    yield* ran("mk login");
    yield* logIn({ api, code: Option.none(), device: "mk" });
    state = yield* gather(api);
    choice = yield* ask(Array.filter(choices({ state, create: createAt }), ({ value }) => value !== "login"));
  }
  switch (choice) {
    case "login":
      return;
    case "create": {
      const directory = yield* createGame({ inside: false, api });
      return yield* develop(directory, devDefaults);
    }
    case "open": {
      const options = [...Option.match(state.project, { onNone: () => [], onSome: ({ directory }) => [tilde({ file: directory, home: where.home })] }), ...state.projects];
      const chosen = options.length === 1 ? options[0]! : yield* Prompt.Select({ message: "Which project?", choices: Array.map(options, (directory) => ({ title: directory, value: directory })) });
      yield* ran(`mk dev ${chosen}`);
      return yield* develop(expand({ text: chosen, ...where }), devDefaults);
    }
    case "add-game":
    case "add-proxy": {
      const part: Part = choice === "add-game" ? "game" : "proxy";
      yield* ran(`mk add ${part}`);
      yield* addPart(".", part, Option.none());
      return yield* printNext([{ command: "mk dev", does: "Build it all and play it on this machine" }]);
    }
    case "play":
      for (const line of playLines(state)) yield* Console.log(line);
      return;
    case "nothing":
      return yield* printNext(statusSteps(state));
  }
});

/** A short status of `state`, as lines: account and API, project, networks, local stack. */
export const statusLines = (state: State): ReadonlyArray<string> => [
  Option.match(state.account, { onNone: () => `Not logged in at ${state.api}`, onSome: (name) => `${name} at ${state.api}` }),
  ...Option.match(state.project, { onNone: () => [], onSome: ({ targets }) => [`Project here${targets.length > 0 ? `, deploys to ${Array.join(targets, ", ")}` : ", no target yet"}`] }),
  ...Option.match(state.networks, {
    onNone: () => [],
    onSome: (networks) => [networks.length === 0 ? "No network yet" : `Networks: ${Array.join(Array.map(networks, (network) => joinAddress({ network, domain: state.domain, api: state.api })), ", ")}`],
  }),
  state.localStack ? "The local Minekube API runs (mk dev)" : "Nothing runs on this machine",
];

const Status = Schema.Struct({
  api: Schema.String,
  account: Schema.NullOr(Schema.String),
  networks: Schema.NullOr(Schema.Array(Schema.String)),
  project: Schema.NullOr(Schema.Struct({ directory: Schema.String, targets: Schema.Array(Schema.String), missing: Schema.Array(Schema.Literals(["game", "proxy"])) })),
  projects: Schema.Array(Schema.String),
  localStack: Schema.Boolean,
  next: StepsJson,
});

/** A bare `mk`: the menu at a person's terminal, else the status and next steps, as JSON with `--json`. */
export const status = Effect.fn("status")(function* (json: boolean) {
  const api = yield* commandApi(Option.none(), { project: "here", fallback: "build" });
  const output = yield* Output;
  if (output.interactive && !json) return yield* menu(api);
  const state = yield* gather(api);
  if (json) {
    const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Status))({
      api,
      account: Option.getOrNull(state.account),
      networks: Option.getOrNull(state.networks),
      project: Option.getOrNull(state.project),
      projects: state.projects,
      localStack: state.localStack,
      next: statusSteps(state),
    });
    return yield* Console.log(encoded);
  }
  for (const line of statusLines(state)) yield* Console.log(line);
  yield* printNext(statusSteps(state));
});

/** After `mk login`: the menu at a person's terminal, else the next steps. */
export const afterLogin = Effect.fn("afterLogin")(function* (api: string) {
  const output = yield* Output;
  if (output.interactive) return yield* menu(api);
  const state = yield* gather(api);
  yield* printNext(statusSteps(state));
});
