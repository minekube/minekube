/**
 * `mk deploy`, `mk plan` and `mk destroy`: the project's own Alchemy on the project's stack (`alchemy.run.ts`), which
 * declares its network, servers and deployments. Each is the Alchemy command of that name for a stage, with the
 * Minekube API the stack's providers call chosen as every command of `mk` chooses it (`--api`, MINEKUBE_API, this
 * build's); nothing of the stack is read here. With `--json` Alchemy's `--log-format json` events are folded into one
 * stable summary of the resources and what happens to them (`stack-events.ts`).
 */
import { Effect, Option, Runtime, Schema, Stream } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { apiFlag } from "./apis.ts";
import { home } from "./installation.ts";
import { asOwner } from "./minekube-api.ts";
import { Output, jsonFlag, printJson } from "./output.ts";
import * as Project from "./project.ts";
import { changes, counts, fold, listed, parseLine, type Resources, StackResource } from "./stack-events.ts";

/** The stage `mk deploy`, `mk plan` and `mk destroy` act on unless one is named: the one `mk init`'s network is the project's own in. */
export const defaultStage = "prod";

/** Alchemy ended with a failure it told already. */
class StackFailed extends Schema.TaggedError<StackFailed, { readonly brand: unique symbol }>()("StackFailed", { exitCode: Schema.Int }) {
  readonly [Runtime.errorReported] = false;

  get [Runtime.errorExitCode]() {
    return this.exitCode;
  }
}

/** The Alchemy commands `mk` runs on the stack. */
export type StackCommand = "deploy" | "plan" | "destroy";

/** What `--json` prints of a run: the stage, what Alchemy did to each resource, and how many of each. */
export const StackSummary = Schema.Struct({
  command: Schema.Literals(["deploy", "plan", "destroy"]),
  stage: Schema.String,
  /** Whether the plan changes anything: some resource is not left as it is. */
  changes: Schema.Boolean,
  /** How many resources each action of the plan has. */
  counts: Schema.Record(Schema.String, Schema.Int),
  resources: Schema.Array(StackResource),
});
export type StackSummary = typeof StackSummary.Type;

/** The summary of a run of `command` that ended with `resources`. */
export const summaryOf = ({ command, stage, resources }: { readonly command: StackCommand; readonly stage: string; readonly resources: Resources }): StackSummary => {
  const each = listed(resources);
  return { command, stage, changes: changes(each), counts: counts(each), resources: each };
};

/**
 * `alchemy <command> --stage <stage>` in the project in `root`, with the Minekube API the stack calls (`MINEKUBE_API`,
 * which its providers read). Without `json` Alchemy talks to the terminal itself; with it, its events come back folded
 * into a summary, and what it says on stderr (its errors) still goes to ours. Fails with Alchemy's exit code.
 */
export const run = Effect.fn("run")(function* (given: {
  readonly root: string;
  readonly command: StackCommand;
  readonly stage: string;
  readonly api: string;
  readonly yes: boolean;
  readonly json: boolean;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* Output;
  const bin = yield* Project.alchemyBin(given.root);
  // Alchemy asks before it changes something, at a terminal; without one it must not wait for an answer.
  const asks = given.command !== "plan" && !given.yes && output.interactive && !given.json;
  const flags = [
    ...(given.command !== "plan" && given.yes ? ["--yes"] : []),
    ...(asks ? [] : ["--no-input"]),
    ...(given.json ? ["--log-format", "json"] : []),
  ];
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [bin, given.command, "--stage", given.stage, ...flags], {
    cwd: given.root,
    env: { MINEKUBE_API: given.api, MINEKUBE_HOME: yield* home },
    extendEnv: true,
    stdin: given.json ? "ignore" : "inherit",
    stdout: given.json ? "pipe" : "inherit",
    stderr: "inherit",
  }));
  const resources = given.json
    ? yield* Stream.decodeText(handle.stdout).pipe(
      Stream.splitLines,
      Stream.runFold((): Resources => ({}), (all, line) => Option.match(parseLine(line), { onNone: () => all, onSome: (event) => fold(all, event) })),
    )
    : {};
  const exitCode = yield* handle.exitCode;
  if (given.json) yield* printJson(StackSummary)(summaryOf({ command: given.command, stage: given.stage, resources }));
  if (exitCode !== 0) return yield* StackFailed.make({ exitCode });
}, Effect.scoped);

const rootFlag = Flag.String("root").pipe(
  Flag.withDefault("."),
  Flag.withMetavar("dir"),
  Flag.withDescription("The project: the directory with its alchemy.run.ts."),
);

const stageArgument = Argument.String("stage").pipe(
  Argument.withDefault(defaultStage),
  Argument.withDescription(`The stage of the stack: a name Alchemy keeps its state of the stack under, and the stack's own choice of what it declares for it (mk init's network is the project's in ${defaultStage}, and its name with the stage after it in any other). Default ${defaultStage}.`),
);

const yesFlag = Flag.Boolean("yes").pipe(
  Flag.withAlias("y"),
  Flag.withDefault(false),
  Flag.withDescription("Do not ask before changing anything. Without it Alchemy asks at a terminal and fails where it cannot ask."),
);

const apiOption = apiFlag.pipe(Flag.withDescription(
  "The Minekube API the stack's providers call: local, a name this build knows such as staging, or a URL. Defaults to MINEKUBE_API, else the API this build was made for (the local one in a checkout). A stack that names its API in Minekube.providers uses that one.",
));

const jsonOption = jsonFlag.pipe(Flag.withDescription("Print one JSON summary of the run instead of Alchemy's own output: each resource with what the plan does to it and where applying left it, and how many resources each action has."));

export const deployCommand = Command.make("deploy", { stage: stageArgument, root: rootFlag, api: apiOption, yes: yesFlag, json: jsonOption }, ({ stage, root, api, yes, json }) =>
  Effect.flatMap(Project.find(root), (project) => run({ root: project, command: "deploy", stage, api, yes, json })),
).pipe(
  Command.withShortDescription("Deploy the project's stack to a stage"),
  Command.withDescription(
    ("Run alchemy deploy on the project's stack (alchemy.run.ts), the project's own Alchemy: it builds the project's bundles, uploads them as a version of the stack's network, " +
    "creates what the stack declares that is not there (the network, its servers) and deploys the version to the servers its deployments name, which swap it in, players connected. " +
    "A second deploy with nothing changed changes nothing.") + `\n\n${asOwner}`,
  ),
  Command.withExamples([
    { command: "mk deploy", description: `Deploy the stage ${defaultStage}` },
    { command: "mk deploy staging --api staging", description: "Deploy the stage staging to Minekube's staging API" },
    { command: "mk deploy --json --yes", description: "Deploy without asking, and print what happened to each resource as JSON" },
  ]),
);

export const planCommand = Command.make("plan", { stage: stageArgument, root: rootFlag, api: apiOption, json: jsonOption }, ({ stage, root, api, json }) =>
  Effect.flatMap(Project.find(root), (project) => run({ root: project, command: "plan", stage, api, yes: false, json })),
).pipe(
  Command.withShortDescription("Show what deploying the stack would change"),
  Command.withDescription(
    ("Run alchemy plan on the project's stack: what a deploy to the stage would create, update, replace or delete, which changes nothing.") + `\n\n${asOwner}`,
  ),
  Command.withExamples([
    { command: "mk plan", description: `What deploying the stage ${defaultStage} would change` },
    { command: "mk plan --json", description: "The same as JSON: each resource with its action, and how many resources each action has" },
  ]),
);

export const destroyCommand = Command.make("destroy", { stage: stageArgument, root: rootFlag, api: apiOption, yes: yesFlag, json: jsonOption }, ({ stage, root, api, yes, json }) =>
  Effect.flatMap(Project.find(root), (project) => run({ root: project, command: "destroy", stage, api, yes, json })),
).pipe(
  Command.withShortDescription("Destroy what the stack declared on a stage"),
  Command.withDescription(
    ("Run alchemy destroy on the project's stack: everything the stage holds is deleted, the servers first, and Alchemy asks before at a terminal. A network stays until the Minekube API can delete one.") + `\n\n${asOwner}`,
  ),
  Command.withExamples([{ command: "mk destroy staging", description: "Delete everything the stage staging holds" }]),
);
