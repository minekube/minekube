/**
 * `mk add <part>`: a part the project lacks, as `mk init` would have written it: a game for Paper, or proxy code for
 * the network on Velocity.
 */
import { Array, Console, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { copyTypes } from "./install-files.ts";
import { installation } from "./installation.ts";
import { Output, printJson, styles } from "./output.ts";
import { printNext, StepsJson, type Step } from "./next.ts";
import { allParts, installDependencies, missingParts, type Part, partNames, partPlatform, partVersion, writePart } from "./parts.ts";
import { platformsIn } from "./stack-edit.ts";
import { done, StepsToStderr } from "./steps.ts";
import { generateAll } from "./types.ts";

const Added = Schema.Struct({
  part: Schema.Literals(["game", "proxy"]),
  bundle: Schema.String,
  files: Schema.Array(Schema.String),
  version: Schema.String,
  /** The lines alchemy.run.ts still needs, when mk could not place them itself. */
  linesToAdd: Schema.NullOr(Schema.Array(Schema.String)),
  next: StepsJson,
});

const next: ReadonlyArray<Step> = [{ command: "mk dev", does: "Build it all and play it on this machine" }];

/** Whether the project in `directory` has its Minekube SDK from the release `build`. */
const sdkFrom = Effect.fn("sdkFrom")(function* (directory: string, build: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(directory, "package.json"));
  return String.includes(`/${build}/minekube-`)(text);
});

/** Adds `part` to the project in `root`, refusing a part it has. */
export const addPart = Effect.fn("addPart")(function* (root: string, part: Part, given: Option.Option<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.resolve(root);
  const stack = yield* fs.readFileString(path.join(directory, "alchemy.run.ts")).pipe(Effect.option);
  if (Option.isNone(stack)) {
    return yield* CliError.UserError.make({ cause: `No Minekube project in ${directory}: it has no alchemy.run.ts. Create one with mk init.` });
  }
  if (!missingParts(platformsIn(stack.value)).includes(part)) {
    return yield* CliError.UserError.make({ cause: `This project has ${partNames[part]} already; mk add adds a part it lacks.` });
  }
  const platform = partPlatform[part];
  const version = yield* partVersion(part, given);
  const added = yield* writePart({ directory, part, version });
  // The part's code is this build's template, its SDK the project's own: from another build, it may not fit.
  const current = yield* installation;
  if (current._tag === "Release" && !(yield* sdkFrom(directory, current.manifest.build))) {
    yield* Console.error(`Warning: this project's Minekube SDK is not from build ${current.manifest.build}, whose template mk add wrote; if bun run check finds errors in ${path.dirname(added.files[0] ?? ".")}/, the SDK predates it.`);
  }
  const generated = yield* generateAll([[platform, { version }]]);
  yield* copyTypes(directory, generated);
  yield* installDependencies(directory);
  yield* done({ title: `Added ${partNames[part]}`, detail: `bundle ${added.bundle}, ${Array.join(Array.dedupe(Array.map(added.files, (file) => path.dirname(file))), ", ")}` });
  return added;
});

export const addCommand = Command.make("add", {
  part: Argument.Literals("part", allParts).pipe(Argument.withDescription("What to add: game, a game for Paper in src/, or proxy, a proxy bundle for Velocity in proxy/.")),
  paper: Flag.String("paper").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Paper version a new game is built for. Defaults to the newest with a stable build that a host runs.")),
  velocity: Flag.String("velocity").pipe(Flag.optional, Flag.withMetavar("version"), Flag.withDescription("The Velocity version a new proxy bundle is built for. Defaults to the newest with a stable build.")),
  json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Print what was added as JSON, for scripts and agents; the steps go to stderr.")),
}, ({ part, paper, velocity, json }) =>
  Effect.gen(function* () {
    const given = part === "game" ? paper : velocity;
    const add = addPart(".", part, given);
    if (json) {
      const added = yield* add.pipe(Effect.provideService(StepsToStderr, true));
      return yield* printJson(Added)({ part, bundle: added.bundle, files: added.files, version: added.version, linesToAdd: Option.getOrNull(added.linesToAdd), next });
    }
    const added = yield* add;
    if (Option.isSome(added.linesToAdd)) {
      const output = yield* Output;
      yield* Console.log("alchemy.run.ts is not written as mk init writes it, so mk left it alone. Add these lines yourself:");
      for (const line of added.linesToAdd.value) yield* Console.log(`  ${String.startsWith("//")(line) ? styles(output.color).dim(line) : line}`);
    }
    yield* printNext(next);
  }),
).pipe(
  Command.withShortDescription("Add a game or proxy code to the project"),
  Command.withDescription(
    "Add a part the project lacks, as mk init writes it: a game for Paper in src/, or a proxy bundle for Velocity in proxy/. " +
      "mk writes its files, adds its platform, server and deployment to alchemy.run.ts and its SDK to package.json, generates its types and runs bun install. " +
      "It overwrites no file; when alchemy.run.ts is not shaped as mk init writes it, mk prints the lines to add instead.",
  ),
  Command.withExamples([
    { command: "mk add proxy", description: "Proxy code for your network, next to the game" },
    { command: "mk add game", description: "A game, next to the proxy code" },
  ]),
);
