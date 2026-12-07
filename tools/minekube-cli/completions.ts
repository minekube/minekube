/**
 * `mk completions install` and `uninstall`: Effect's completion script for the shell, in the folder that shell loads
 * completions from on its own, so no rc file changes but for zsh without a folder of the user's in its `fpath`.
 */
import { Array, Config, Console, Context, Effect, FileSystem, Option, Path, Schema, Stream, String } from "effect";
import { Command, Completions, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home } from "./installation.ts";
import { Output } from "./output.ts";

export type Shell = "bash" | "zsh" | "fish";
const shells: ReadonlyArray<Shell> = ["bash", "zsh", "fish"];

/** The shell `$SHELL` names, if `mk` completes for it. */
export const shellOf = (variable: string): Option.Option<Shell> => {
  const name = Array.last(String.split(variable, "/"));
  return Array.findFirst(shells, (shell) => Option.contains(name, shell));
};

/**
 * Where zsh's completion function goes: the first folder in `fpath` under the home directory that `writable` takes,
 * else `~/.zsh/completions`, which the user adds to `fpath` (`added: false`).
 */
export const zshDirectory = (given: { readonly fpath: ReadonlyArray<string>; readonly home: string; readonly writable: (directory: string) => boolean }) =>
  Option.match(Array.findFirst(given.fpath, (directory) => String.startsWith(`${given.home}/`)(directory) && given.writable(directory)), {
    onNone: () => ({ directory: `${given.home}/.zsh/completions`, inPath: false }),
    onSome: (directory) => ({ directory, inPath: true }),
  });

/** The file each shell loads completions for `mk` from, in the user's own folders. */
const fileOf = Effect.fn("fileOf")(function* (shell: Shell, user: string) {
  const path = yield* Path.Path;
  switch (shell) {
    case "fish": {
      const config = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(path.join(user, ".config")));
      return { file: path.join(config, "fish", "completions", "mk.fish"), inPath: true };
    }
    case "bash": {
      const data = yield* Config.String("XDG_DATA_HOME").pipe(Config.withDefault(path.join(user, ".local", "share")));
      return { file: path.join(data, "bash-completion", "completions", "mk"), inPath: true };
    }
    case "zsh": {
      const fs = yield* FileSystem.FileSystem;
      const fpath = yield* zshFpath;
      const writable = yield* Effect.filter(fpath, (directory) => fs.access(directory, { writable: true }).pipe(Effect.as(true), Effect.orElseSucceed(() => false)));
      const { directory, inPath } = zshDirectory({ fpath, home: user, writable: (directory) => Array.contains(writable, directory) });
      return { file: path.join(directory, "_mk"), inPath };
    }
  }
});

/** The `fpath` of the user's interactive zsh, as their `.zshrc` leaves it; empty when zsh does not answer. */
const zshFpath = Effect.scoped(Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(ChildProcess.make("zsh", ["-i", "-c", "print -rl -- '--fpath--' $fpath"], { stdin: "ignore", stderr: "ignore" }));
  const text = yield* Stream.mkString(Stream.decodeText(handle.stdout));
  yield* handle.exitCode;
  const lines = String.split(text, "\n");
  return Array.filter(Array.drop(lines, Array.findFirstIndex(lines, (line) => line === "--fpath--").pipe(Option.getOrElse(() => lines.length)) + 1), (line) => line !== "");
})).pipe(Effect.timeout("5 seconds"), Effect.orElseSucceed((): ReadonlyArray<string> => []));

/** A path with the home directory as `~`, as the user reads it. */
const tilde = (file: string, user: string) => (String.startsWith(`${user}/`)(file) ? `~${String.slice(user.length)(file)}` : file);

const shellFlag = Flag.Literals("shell", shells).pipe(Flag.optional, Flag.withDescription("The shell. Defaults to the one $SHELL names."));

/** The shell to complete for: `--shell`, else `$SHELL`'s. */
const chosenShell = Effect.fn("chosenShell")(function* (flag: Option.Option<Shell>) {
  if (Option.isSome(flag)) return flag.value;
  const variable = yield* Config.String("SHELL").pipe(Config.withDefault(""));
  return yield* Effect.fromOption(shellOf(variable)).pipe(
    Effect.mapError(() => CompletionsFailed.make({ message: `mk completes in bash, zsh and fish, and $SHELL is ${variable === "" ? "not set" : variable}. Pass --shell.` })),
  );
});

class CompletionsFailed extends Schema.TaggedError<CompletionsFailed, { readonly brand: unique symbol }>()("CompletionsFailed", { message: Schema.String }) {}

const userHome = Config.String("HOME");

const install = Command.make("install", { shell: shellFlag }, ({ shell: flag }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const shell = yield* chosenShell(flag);
    const user = yield* userHome;
    const { file, inPath } = yield* fileOf(shell, user);
    const root = yield* RootCommand;
    const script = Completions.generate("mk", shell, Completions.fromCommand(root));
    const current = yield* fs.readFileString(file).pipe(Effect.option);
    if (Option.contains(current, script)) return yield* Console.log(`Tab completion for ${shell} is up to date in ${tilde(file, user)}.`);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, script);
    yield* Console.log(`Installed tab completion for ${shell} in ${tilde(file, user)}. Open a new shell to use it.`);
    if (!inPath) yield* Console.log(`Add this line to ~/.zshrc, before compinit: fpath=(${tilde(path.dirname(file), user)} $fpath)`);
  })).pipe(
  Command.withShortDescription("Add tab completion for mk to your shell"),
  Command.withDescription(
    "Writes the completion script of mk, its commands and flags, where your shell loads completions on its own: " +
      "~/.config/fish/completions for fish, ~/.local/share/bash-completion/completions for bash (with bash-completion), " +
      "and for zsh a folder of yours in fpath, else ~/.zsh/completions, with the line to add to ~/.zshrc. Running it again updates it.",
  ),
);

const uninstall = Command.make("uninstall", { shell: shellFlag }, ({ shell: flag }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const shell = yield* chosenShell(flag);
    const user = yield* userHome;
    const { file } = yield* fileOf(shell, user);
    const there = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    if (!there) return yield* Console.log(`No tab completion for ${shell} to remove.`);
    yield* fs.remove(file);
    yield* Console.log(`Removed tab completion for ${shell} from ${tilde(file, user)}.`);
  })).pipe(
  Command.withShortDescription("Remove mk's tab completion from your shell"),
  Command.withDescription("Removes the completion script mk completions install wrote for your shell."),
);

/** `mk` itself, whose commands the script completes; `cli.ts` provides it, as `mk` holds `mk completions`. */
export class RootCommand extends Context.Service<RootCommand, Command.Command.Any>()("@minekube/cli/completions/RootCommand") {}

/** `mk completions`. */
export const completions =
  Command.make("completions").pipe(
    Command.withShortDescription("Add or remove tab completion for your shell"),
    Command.withDescription("Tab completion of mk's commands and flags in bash, zsh and fish. mk --completions <shell> prints the script itself."),
    Command.withExamples([{ command: "mk completions install", description: "For the shell $SHELL names" }]),
    Command.withSubcommands([install, uninstall]),
  );

/** Where the tip to install completions is remembered as shown, in the Minekube home. */
const tipFile = Effect.map(Effect.all([home, Path.Path], { concurrency: 1 }), ([directory, path]) => path.join(directory, "tips", "completions"));

/**
 * Once, at a person's terminal (both ends, so a pipe never gets it): the tip that `mk completions install` adds tab completion, unless this run is about
 * completions already. It never fails the command.
 */
export const tipOnce = (args: ReadonlyArray<string>) => Effect.gen(function* () {
  const output = yield* Output;
  if (!output.interactive || Array.some(args, (arg) => arg === "completions" || arg === "--completions")) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* tipFile;
  if (yield* fs.exists(file)) return;
  const shell = yield* Config.String("SHELL").pipe(Config.withDefault(""), Effect.map(shellOf));
  if (Option.isNone(shell)) return;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, "shown\n");
  yield* Console.log(`Tip: mk completions install adds tab completion for ${shell.value}.`);
}).pipe(Effect.ignore);
