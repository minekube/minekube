import { Effect, FileSystem, Path, Runtime, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { clientCommand } from "./client.ts";
import { daemonCommand } from "./daemon.ts";
import { devCommand } from "./dev.ts";
import { deploymentsCommand, rollbackCommand, undeployCommand, versionsCommand } from "./versions.ts";
import { deployCommand, destroyCommand, planCommand } from "./stack.ts";
import { serverCommand } from "./server.ts";
import { loginCommand, logoutCommand, whoamiCommand } from "./login.ts";
import { accessCommand, oidcCommand } from "./access.ts";
import { claimCommand, networkCommand, apiCommand } from "./minekube-api.ts";
import { hostsCommand, instancesCommand } from "./instances.ts";
import { profileCommand } from "./profile.ts";
import { routeCommand } from "./routes.ts";
import { relayCommand } from "./relay.ts";
import { shareCommand } from "./share.ts";
import { typesCommand } from "./types.ts";
import { initCommand } from "./init.ts";
import { addCommand } from "./add.ts";
import { status } from "./start.ts";
import { eulaCommand } from "./eula.ts";
import { OutputSetting } from "./help.ts";
import { completions } from "./completions.ts";
import { upgradeCommand } from "./upgrade.ts";

const CheckManifest = Schema.fromJsonString(Schema.Struct({
  scripts: Schema.Struct({ check: Schema.String }),
}));

class CheckFailed extends Schema.TaggedError<CheckFailed, { readonly brand: unique symbol }>()("CheckFailed", { exitCode: Schema.Int }) {
  readonly [Runtime.errorReported] = false;

  get [Runtime.errorExitCode]() {
    return this.exitCode;
  }
}

const check = Command.make("check", {
  directory: Argument.String("directory").pipe(Argument.withDefault(".")),
}, ({ directory }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const cwd = path.resolve(directory);
    yield* fs.readFileString(path.join(cwd, "package.json")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CheckManifest)),
      Effect.mapError((cause) => CliError.UserError.make({
        cause,
        userMessage: `Expected a package.json with a check script in ${cwd}.`,
      })),
    );
    const exitCode = yield* spawner.exitCode(ChildProcess.make(process.execPath, ["run", "check"], {
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }));
    if (exitCode !== 0) return yield* CheckFailed.make({ exitCode });
  }),
).pipe(
  Command.withShortDescription("Type-check and lint the project"),
  Command.withDescription("Run the project's check script (bun run check): the type check and lint every project from mk init has. Exits with its exit code."),
);

/** The `mk` command and all its subcommands, by task: `cli.ts` runs it, `reference.ts` documents it. */
export const command = Command.make("mk", {
  json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Without a command: the status and next steps as JSON.")),
}, ({ json }) => status(json)).pipe(
  Command.withDescription("Develop, test and ship Minecraft games and networks with Minekube."),
  Command.withGlobalFlags([OutputSetting]),
  Command.withSubcommands([
    { group: "Develop", commands: [initCommand, addCommand, devCommand, check, profileCommand, typesCommand] },
    { group: "Ship", commands: [deployCommand, planCommand, destroyCommand, versionsCommand, deploymentsCommand, rollbackCommand, undeployCommand] },
    { group: "Networks", commands: [networkCommand, instancesCommand, hostsCommand, routeCommand, accessCommand, oidcCommand, claimCommand] },
    { group: "Account", commands: [loginCommand, logoutCommand, whoamiCommand] },
    { group: "Local services", commands: [serverCommand, clientCommand, daemonCommand, apiCommand, relayCommand, shareCommand, eulaCommand] },
    { group: "Shell", commands: [upgradeCommand, completions] },
  ]),
  Command.withExamples([
    { command: "mk login", description: "Log in, then choose what to do next" },
    { command: "mk dev", description: "Create a game, or open this one, and play it" },
    { command: "mk deploy", description: "Put it online" },
    { command: "mk", description: "Where you stand, and what to do next" },
  ]),
);
