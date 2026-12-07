/**
 * `mk completions install` and `uninstall`: Effect's completion script for the shell, in the folder that shell loads
 * completions from on its own, so no rc file changes but for zsh without a folder of the user's in its `fpath`, and
 * PowerShell, which loads nothing on its own: its profile gets one line that loads the script next to it.
 */
import { homedir } from "node:os";
import { Array, Config, Console, Context, Effect, FileSystem, Option, Path, Record, Schema, Stream, String } from "effect";
import { Command, Completions, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home } from "./installation.ts";
import { Output } from "./output.ts";
import { tilde } from "./scaffold.ts";

export type Shell = "bash" | "zsh" | "fish" | "powershell";
const shells: ReadonlyArray<Shell> = ["bash", "zsh", "fish", "powershell"];

/** The shell `$SHELL` names, if `mk` completes for it; `pwsh` is PowerShell. */
export const shellOf = (variable: string): Option.Option<Shell> => {
  const name = Option.map(Array.last(String.split(variable, /[/\\]/)), (last) => String.replace(/\.exe$/i, "")(last));
  if (Option.contains(name, "pwsh")) return Option.some("powershell");
  return Array.findFirst(shells, (shell) => Option.contains(name, shell));
};

/** The person's shell: the one `$SHELL` names, else PowerShell on Windows, which sets no `$SHELL`. */
export const shellFor = (given: { readonly variable: string; readonly platform: string }): Option.Option<Shell> =>
  given.variable === "" && given.platform === "win32" ? Option.some("powershell") : shellOf(given.variable);

const currentShell = Config.String("SHELL").pipe(Config.withDefault(""), Effect.map((variable) => shellFor({ variable, platform: process.platform })));

/**
 * Where zsh's completion function goes: the first folder in `fpath` under the home directory that `writable` takes,
 * else `~/.zsh/completions`, which the user adds to `fpath` (`added: false`).
 */
export const zshDirectory = (given: { readonly fpath: ReadonlyArray<string>; readonly home: string; readonly writable: (directory: string) => boolean }) =>
  Option.match(Array.findFirst(given.fpath, (directory) => String.startsWith(`${given.home}/`)(directory) && given.writable(directory)), {
    onNone: () => ({ directory: `${given.home}/.zsh/completions`, inPath: false }),
    onSome: (directory) => ({ directory, inPath: true }),
  });

/** The file each shell but PowerShell loads completions for `mk` from, in the user's own folders. */
const fileOf = Effect.fn("fileOf")(function* (shell: Exclude<Shell, "powershell">, user: string) {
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

/** A PowerShell on this machine: the profile it runs for every host of the user, and its execution policy. */
interface PowerShell {
  readonly name: string;
  readonly profile: string;
  readonly policy: string;
}

/** The execution policies under which PowerShell runs no profile we write: none at all, or only signed ones. */
const blocking: ReadonlyArray<string> = ["Restricted", "AllSigned"];

/**
 * `environment` without PSModulePath, whatever its case, so a PowerShell finds its own modules. PowerShell 7 adds its
 * module folders to it for the processes it starts, and Windows PowerShell started from it then cannot load the
 * modules of its own that define Get-ExecutionPolicy, Join-Path and the rest outside its core.
 */
export const ownModules = (environment: { readonly [name: string]: string | undefined }) =>
  Record.filter(environment, (value, name) => value !== undefined && String.toLowerCase(name) !== "psmodulepath");

/** What a PowerShell answers about itself, if it runs. */
const askPowerShell = (command: string, name: string) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PROFILE.CurrentUserAllHosts; Get-ExecutionPolicy"], {
        // oxlint-disable-next-line effecttsgo/process-env -- the environment mk runs in, as the PowerShell would get it.
        env: ownModules(process.env),
        extendEnv: false,
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    const text = yield* Stream.mkString(Stream.decodeText(handle.stdout));
    const code = yield* handle.exitCode;
    const lines = Array.map(String.split(String.trim(text), /\r?\n/), String.trim);
    const [profile, policy] = [Array.get(lines, 0).pipe(Option.getOrElse(() => "")), Array.get(lines, 1).pipe(Option.getOrElse(() => ""))];
    return code === 0 && profile !== "" ? Option.some<PowerShell>({ name, profile, policy }) : Option.none<PowerShell>();
  })).pipe(Effect.timeout("20 seconds"), Effect.orElseSucceed(() => Option.none<PowerShell>()));

/** PowerShell 7 (`pwsh`) and Windows PowerShell, each a profile of its own, those that run here. */
const powerShells = Effect.map(
  Effect.all([askPowerShell("pwsh", "PowerShell"), askPowerShell("powershell", "Windows PowerShell")], { concurrency: 2 }),
  (found) => Array.dedupeWith(Array.getSomes(found), (a, b) => a.profile === b.profile),
);

/** The script's name, next to the profile that loads it. */
const scriptName = "mk-completions.ps1";

/**
 * The line a profile loads the script with, from its own folder wherever that is (OneDrive moves Documents). It calls
 * no cmdlet, so it loads also where PowerShell cannot load its modules, as in Windows PowerShell started from pwsh.
 */
export const profileLine = `. "$PSScriptRoot/${scriptName}" # tab completion for mk; mk completions uninstall removes it`;

/** A profile's text with the line that loads the script, added at its end unless it is there. */
export const withProfileLine = (text: string) => {
  const eol = String.includes("\r\n")(text) || (text === "" && process.platform === "win32") ? "\r\n" : "\n";
  if (Array.some(String.split(text, /\r?\n/), (line) => String.trim(line) === profileLine)) return text;
  return `${text}${text === "" || /\r?\n$/.test(text) ? "" : eol}${profileLine}${eol}`;
};

/** A profile's text without the line that loads the script; every other line keeps its own ending. */
export const withoutProfileLine = (text: string) => {
  const lines = Array.filter(Option.getOrElse(String.match(/[^\r\n]*(?:\r?\n|$)/g)(text), (): ReadonlyArray<string> => []), (line) => line !== "");
  return Array.join(Array.filter(lines, (line) => String.trim(line) !== profileLine), "");
};

/**
 * A profile's bytes as text and back, unchanged but for the lines this changes: UTF-16 as Windows PowerShell's
 * `Out-File` writes it (little-endian, or big-endian with its mark), else byte for byte (UTF-8 with or without its
 * mark, or the ANSI code page), as the line is ASCII.
 */
const profileCodec = (bytes: Uint8Array) => {
  const swapped = (from: Uint8Array) => from.map((_, i) => from[i % 2 === 0 ? i + 1 : i - 1] ?? 0);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: Buffer.from(swapped(bytes)).toString("utf16le"), encode: (text: string) => swapped(new Uint8Array(Buffer.from(text, "utf16le"))) };
  }
  const encoding: BufferEncoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "latin1";
  return { text: Buffer.from(bytes).toString(encoding), encode: (text: string) => new Uint8Array(Buffer.from(text, encoding)) };
};

/**
 * The script with a byte order mark: without one, Windows PowerShell reads a script in the ANSI code page, where some
 * bytes of a UTF-8 character in a description are quotes to it.
 */
const scriptBytes = (script: string) => new TextEncoder().encode(`﻿${script}`);

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Writes the script next to each PowerShell's profile and the line that loads it into the profile. */
const installPowerShell = Effect.fn("installPowerShell")(function* (script: string, user: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* powerShells;
  if (found.length === 0) return yield* CompletionsFailed.make({ message: "No PowerShell runs here: mk looked for pwsh and powershell." });
  const blocked = Array.filter(found, (shell) => Array.contains(blocking, shell.policy));
  const open = Array.filter(found, (shell) => !Array.contains(blocking, shell.policy));
  for (const shell of open) {
    const file = path.join(path.dirname(shell.profile), scriptName);
    const wanted = scriptBytes(script);
    const current = yield* fs.readFile(file).pipe(Effect.option);
    const bytes = yield* fs.readFile(shell.profile).pipe(Effect.orElseSucceed(() => new Uint8Array()));
    const profile = profileCodec(bytes);
    const loaded = withProfileLine(profile.text);
    if (Option.exists(current, (bytes) => sameBytes(bytes, wanted)) && loaded === profile.text) {
      yield* Console.log(`Tab completion for ${shell.name} is up to date in ${tilde({ file, home: user })}.`);
      continue;
    }
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFile(file, wanted);
    if (loaded !== profile.text) yield* fs.writeFile(shell.profile, profile.encode(loaded));
    yield* Console.log(`Installed tab completion for ${shell.name} in ${tilde({ file, home: user })}, which its profile loads. Open a new shell to use it.`);
  }
  const advice = Array.map(
    blocked,
    (shell) => `${shell.name} runs no profile script under its execution policy, ${shell.policy}, so it would not load tab completion. To let it run your own scripts: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned, then mk completions install again.`,
  );
  if (open.length === 0) return yield* CompletionsFailed.make({ message: Array.join(advice, "\n") });
  for (const line of advice) yield* Console.log(line);
});

/** Removes the script next to each PowerShell's profile and the line that loads it; a profile left empty goes too. */
const uninstallPowerShell = Effect.fn("uninstallPowerShell")(function* (user: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let removed = false;
  for (const shell of yield* powerShells) {
    const file = path.join(path.dirname(shell.profile), scriptName);
    const bytes = yield* fs.readFile(shell.profile).pipe(Effect.option);
    let rest = "";
    if (Option.isSome(bytes)) {
      const profile = profileCodec(bytes.value);
      const unloaded = withoutProfileLine(profile.text);
      rest = unloaded;
      if (unloaded !== profile.text) {
        if (String.trim(String.replace(/^﻿/, "")(unloaded)) === "") yield* fs.remove(shell.profile);
        else yield* fs.writeFile(shell.profile, profile.encode(unloaded));
        removed = true;
      }
    }
    // A profile that still names the script (the line changed by hand) keeps it: without it, it would fail on every start.
    if (String.includes(scriptName)(rest)) {
      yield* Console.log(`${tilde({ file: shell.profile, home: user })} still loads ${scriptName}: remove that line, then run mk completions uninstall again.`);
    } else if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) {
      yield* fs.remove(file);
      removed = true;
      yield* Console.log(`Removed tab completion for ${shell.name} from ${tilde({ file, home: user })}.`);
    }
  }
  if (!removed) yield* Console.log("No tab completion for PowerShell to remove.");
});

const shellFlag = Flag.Literals("shell", shells).pipe(Flag.optional, Flag.withDescription("The shell. Defaults to the one $SHELL names, and PowerShell on Windows."));

/** The shell to complete for: `--shell`, else `$SHELL`'s, else PowerShell on Windows. */
const chosenShell = Effect.fn("chosenShell")(function* (flag: Option.Option<Shell>) {
  if (Option.isSome(flag)) return flag.value;
  const variable = yield* Config.String("SHELL").pipe(Config.withDefault(""));
  return yield* Effect.fromOption(shellFor({ variable, platform: process.platform })).pipe(
    Effect.mapError(() => CompletionsFailed.make({ message: `mk completes in bash, zsh, fish and PowerShell, and $SHELL is ${variable === "" ? "not set" : variable}. Pass --shell.` })),
  );
});

class CompletionsFailed extends Schema.TaggedError<CompletionsFailed, { readonly brand: unique symbol }>()("CompletionsFailed", { message: Schema.String }) {}

const install = Command.make("install", { shell: shellFlag }, ({ shell: flag }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const shell = yield* chosenShell(flag);
    const user = homedir();
    const root = yield* RootCommand;
    const script = Completions.generate("mk", shell, Completions.fromCommand(root));
    if (shell === "powershell") return yield* installPowerShell(script, user);
    const { file, inPath } = yield* fileOf(shell, user);
    const current = yield* fs.readFileString(file).pipe(Effect.option);
    if (Option.contains(current, script)) return yield* Console.log(`Tab completion for ${shell} is up to date in ${tilde({ file, home: user })}.`);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, script);
    yield* Console.log(`Installed tab completion for ${shell} in ${tilde({ file, home: user })}. Open a new shell to use it.`);
    if (!inPath) yield* Console.log(`Add this line to ~/.zshrc, before compinit: fpath=(${tilde({ file: path.dirname(file), home: user })} $fpath)`);
  })).pipe(
  Command.withShortDescription("Add tab completion for mk to your shell"),
  Command.withDescription(
    "Writes the completion script of mk, its commands and flags, where your shell loads completions on its own: " +
      "~/.config/fish/completions for fish, ~/.local/share/bash-completion/completions for bash (with bash-completion), " +
      "and for zsh a folder of yours in fpath, else ~/.zsh/completions, with the line to add to ~/.zshrc. " +
      "For PowerShell, both PowerShell 7 and Windows PowerShell where they run, it writes mk-completions.ps1 next to your profile and adds the line that loads it to the profile. " +
      "Running it again updates it.",
  ),
);

const uninstall = Command.make("uninstall", { shell: shellFlag }, ({ shell: flag }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const shell = yield* chosenShell(flag);
    const user = homedir();
    if (shell === "powershell") return yield* uninstallPowerShell(user);
    const { file } = yield* fileOf(shell, user);
    const there = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    if (!there) return yield* Console.log(`No tab completion for ${shell} to remove.`);
    yield* fs.remove(file);
    yield* Console.log(`Removed tab completion for ${shell} from ${tilde({ file, home: user })}.`);
  })).pipe(
  Command.withShortDescription("Remove mk's tab completion from your shell"),
  Command.withDescription("Removes the completion script mk completions install wrote for your shell, and for PowerShell the line in your profile that loads it."),
);

/** `mk` itself, whose commands the script completes; `cli.ts` provides it, as `mk` holds `mk completions`. */
export class RootCommand extends Context.Service<RootCommand, Command.Command.Any>()("@minekube/cli/completions/RootCommand") {}

/** `mk completions`. */
export const completions =
  Command.make("completions").pipe(
    Command.withShortDescription("Add or remove tab completion for your shell"),
    Command.withDescription("Tab completion of mk's commands and flags in bash, zsh, fish and PowerShell. mk --completions <shell> prints the script itself."),
    Command.withExamples([{ command: "mk completions install", description: "For the shell $SHELL names, or PowerShell on Windows" }]),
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
  const shell = yield* currentShell;
  if (Option.isNone(shell)) return;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, "shown\n");
  yield* Console.log(`Tip: mk completions install adds tab completion for ${shell.value === "powershell" ? "PowerShell" : shell.value}.`);
}).pipe(Effect.ignore);
