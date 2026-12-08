/**
 * The person's code editor, for `mk dev`'s `e` key: it opens the project there, so they see the code even when an
 * agent writes it. Found, in this order:
 *
 * 1. the choice remembered in the Minekube home (`editor.json`), once there were several to choose from;
 * 2. `$VISUAL`, then `$EDITOR`, when it names an editor with a window (`code -w`, not `vim`);
 * 3. the editor whose terminal `mk dev` runs in (`__CFBundleIdentifier` on macOS, `TERM_PROGRAM=vscode` with each
 *    fork's own marker, JetBrains' `TERMINAL_EMULATOR`, Zed's `ZED_TERM`);
 * 4. editor commands on the PATH (`cursor`, `code`, `zed`, `idea`, …);
 * 5. installed apps: on macOS by bundle id in `/Applications` and `~/Applications`, opened with `open -b`; on Linux
 *    by their `.desktop` entries; on Windows at their usual install paths.
 *
 * Editors are known by bundle id and command, never by a brand name alone: an app shows under the name it gives itself
 * on this machine (on macOS its `CFBundleDisplayName`, else its `CFBundleName`, else its `.app` folder; the `Name` of
 * its desktop entry on Linux), as its menu bar and Dock show it, so a renamed app still is the editor it was.
 */
import { Array, Config, Duration, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { home } from "./installation.ts";
import { launch } from "./processes.ts";

/** An editor `mk dev` can open a folder in: `command` with the folder after it. */
export const Editor = Schema.Struct({
  /** Which known editor it is: the same for its CLI, its app and its desktop entry. */
  id: Schema.String,
  /** Its name as this machine shows it. */
  name: Schema.String,
  command: Schema.Array(Schema.String),
});
export type Editor = typeof Editor.Type;

/** An editor `mk` knows: how its app, its command and its desktop entry are recognized. */
interface Known {
  readonly id: string;
  /** Its name where nothing on this machine names it. */
  readonly name: string;
  readonly bundleIds: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<string>;
  /** Its Windows executables, under `%LOCALAPPDATA%` or `%ProgramFiles%`. */
  readonly windows: ReadonlyArray<string>;
}

/** Editors with a window, as VS Code's forks, JetBrains' IDEs (IntelliJ above all, for Minecraft) and the rest. */
const known: ReadonlyArray<Known> = [
  { id: "cursor", name: "Cursor", bundleIds: ["com.todesktop.230313mzl4w4u92"], commands: ["cursor"], windows: ["Programs/cursor/Cursor.exe"] },
  { id: "vscode", name: "Visual Studio Code", bundleIds: ["com.microsoft.VSCode"], commands: ["code"], windows: ["Programs/Microsoft VS Code/Code.exe"] },
  { id: "vscode-insiders", name: "VS Code Insiders", bundleIds: ["com.microsoft.VSCodeInsiders"], commands: ["code-insiders"], windows: ["Programs/Microsoft VS Code Insiders/Code - Insiders.exe"] },
  { id: "windsurf", name: "Windsurf", bundleIds: ["com.exafunction.windsurf"], commands: ["windsurf"], windows: ["Programs/Windsurf/Windsurf.exe"] },
  { id: "vscodium", name: "VSCodium", bundleIds: ["com.vscodium"], commands: ["codium"], windows: ["Programs/VSCodium/VSCodium.exe"] },
  { id: "antigravity", name: "Antigravity", bundleIds: ["com.google.antigravity"], commands: ["antigravity"], windows: ["Programs/Antigravity/Antigravity.exe"] },
  { id: "zed", name: "Zed", bundleIds: ["dev.zed.Zed", "dev.zed.Zed-Preview"], commands: ["zed", "zeditor"], windows: ["Programs/Zed/Zed.exe"] },
  { id: "intellij", name: "IntelliJ IDEA", bundleIds: ["com.jetbrains.intellij", "com.jetbrains.intellij.ce"], commands: ["idea"], windows: [] },
  { id: "webstorm", name: "WebStorm", bundleIds: ["com.jetbrains.WebStorm"], commands: ["webstorm"], windows: [] },
  { id: "fleet", name: "Fleet", bundleIds: ["com.jetbrains.fleet"], commands: ["fleet"], windows: [] },
  { id: "sublime", name: "Sublime Text", bundleIds: ["com.sublimetext.4", "com.sublimetext.3"], commands: ["subl"], windows: ["Sublime Text/sublime_text.exe"] },
  { id: "nova", name: "Nova", bundleIds: ["com.panic.Nova"], commands: ["nova"], windows: [] },
];

const byBundleId = (bundleId: string) => Array.findFirst(known, (editor) => Array.contains(editor.bundleIds, bundleId));
const byCommand = (command: string) => Array.findFirst(known, (editor) => Array.contains(editor.commands, command));

/** A variable of the environment, unset and empty alike none. */
export type Lookup = (name: string) => Option.Option<string>;

/** The variables detection reads, through `Config`. */
const variables = ["VISUAL", "EDITOR", "__CFBundleIdentifier", "CURSOR_TRACE_ID", "TERM_PROGRAM", "TERMINAL_EMULATOR", "ZED_TERM", "HOME", "LOCALAPPDATA", "ProgramFiles"];

const environment = Effect.gen(function* () {
  const values = new Map<string, string>();
  for (const name of variables) {
    const value = yield* Config.option(Config.String(name));
    if (Option.isSome(value) && value.value !== "") values.set(name, value.value);
  }
  return (name: string) => Option.fromUndefinedOr(values.get(name));
});

/** The editor `$VISUAL` or `$EDITOR` names, when it is one with a window: its command, without a wait flag. */
export const fromVariables = (variable: Lookup): Option.Option<Editor> => {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = variable(name);
    if (Option.isNone(value)) continue;
    const [binary = "", ...args] = Array.filter(String.split(String.trim(value.value), /\s+/u), (part) => part !== "");
    const base = String.replace(binary, /^.*[\\/]/u, "");
    const editor = byCommand(String.replace(base, /\.(exe|cmd)$/iu, ""));
    if (Option.isSome(editor)) {
      return Option.some({ id: editor.value.id, name: editor.value.name, command: [binary, ...Array.filter(args, (arg) => arg !== "-w" && arg !== "--wait")] });
    }
  }
  return Option.none();
};

/**
 * The editor in the terminal `$VISUAL` or `$EDITOR` names (`nvim`, `hx`, `emacs -nw`), as its words: one that is
 * not an editor with a window (`fromVariables`). The full-screen view of `mk dev` opens a file in it in place of
 * itself, until it exits.
 */
export const terminalCommand = (variable: Lookup): Option.Option<ReadonlyArray<string>> => {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = variable(name);
    if (Option.isNone(value)) continue;
    const words = Array.filter(String.split(String.trim(value.value), /\s+/u), (part) => part !== "");
    const [binary] = words;
    if (binary === undefined) continue;
    const base = String.replace(String.replace(binary, /^.*[\\/]/u, ""), /\.(exe|cmd)$/iu, "");
    return Option.isSome(byCommand(base)) ? Option.none() : Option.some(words);
  }
  return Option.none();
};

/** `terminalCommand` of this environment. */
export const inTerminal = Effect.map(environment, terminalCommand);

/** The editor whose terminal this runs in, if it says so. */
export const fromTerminal = ({ variable, apps }: { readonly variable: Lookup; readonly apps: ReadonlyArray<Editor> }): Option.Option<Editor> => {
  const app = (id: string) => Array.findFirst(apps, (editor) => editor.id === id);
  const bundle = Option.flatMap(variable("__CFBundleIdentifier"), byBundleId);
  if (Option.isSome(bundle)) return Option.orElse(app(bundle.value.id), () => Option.some({ id: bundle.value.id, name: bundle.value.name, command: ["open", "-b", bundle.value.bundleIds[0] ?? ""] }));
  const id = Option.isSome(variable("CURSOR_TRACE_ID"))
    ? Option.some("cursor")
    : variable("TERM_PROGRAM").pipe(
      Option.filter((value) => value === "vscode"),
      Option.as("vscode"),
      Option.orElse(() => variable("TERMINAL_EMULATOR").pipe(Option.filter((value) => String.startsWith("JetBrains")(value)), Option.as("intellij"))),
      Option.orElse(() => variable("ZED_TERM").pipe(Option.as("zed"))),
    );
  return Option.flatMap(id, (found) => Option.orElse(app(found), () => Option.flatMap(Array.findFirst(known, (editor) => editor.id === found), (editor) => {
    const command = Array.findFirst(editor.commands, (name) => Bun.which(name) !== null);
    return Option.map(command, (name) => ({ id: editor.id, name: editor.name, command: [name] }));
  })));
};

/** Editor commands on the PATH. */
const onPath = (): ReadonlyArray<Editor> =>
  Array.flatMap(known, (editor) => {
    const command = Array.findFirst(editor.commands, (name) => Bun.which(name) !== null);
    return Option.isSome(command) ? [{ id: editor.id, name: editor.name, command: [command.value] }] : [];
  });

/**
 * The name a macOS app shows in its menu bar and the Dock: its `CFBundleDisplayName`, else its `CFBundleName`, else
 * its `.app` folder's. A folder can be named anything, as an app installed under another product's name is.
 */
export const appName = ({ displayName, bundleName, folder }: { readonly displayName: string; readonly bundleName: string; readonly folder: string }) =>
  String.isNonEmpty(displayName) ? displayName : String.isNonEmpty(bundleName) ? bundleName : String.replace(folder, /\.app$/u, "");

/** Installed macOS apps of known editors, by bundle id, each under the name it gives itself (`appName`). */
const macApps = (variable: Lookup) => Effect.gen(function* () {
  if (process.platform !== "darwin") return [];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const folders = ["/Applications", ...Option.toArray(Option.map(variable("HOME"), (home) => path.join(home, "Applications")))];
  const editors: Array<Editor> = [];
  for (const folder of folders) {
    const entries = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      if (!String.endsWith(".app")(entry)) continue;
      const app = path.join(folder, entry);
      const key = (name: string) =>
        spawner.string(ChildProcess.make("plutil", ["-extract", name, "raw", "-o", "-", path.join(app, "Contents", "Info.plist")], { stdin: "ignore" })).pipe(
          Effect.map(String.trim),
          Effect.orElseSucceed(() => ""),
        );
      const bundleId = yield* key("CFBundleIdentifier");
      const editor = byBundleId(bundleId);
      if (Option.isNone(editor)) continue;
      const displayName = yield* key("CFBundleDisplayName");
      const bundleName = yield* key("CFBundleName");
      const name = appName({ displayName, bundleName, folder: entry });
      editors.push({ id: editor.value.id, name, command: ["open", "-b", bundleId] });
    }
  }
  return editors;
});

/** Editors of the Linux desktop entries, each by its `Name`, opened with its `Exec` command. */
const linuxApps = (variable: Lookup) => Effect.gen(function* () {
  if (process.platform !== "linux") return [];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folders = [
    ...Option.toArray(Option.map(variable("HOME"), (home) => path.join(home, ".local/share/applications"))),
    "/usr/share/applications",
    "/usr/local/share/applications",
    "/var/lib/flatpak/exports/share/applications",
    "/var/lib/snapd/desktop/applications",
  ];
  const editors: Array<Editor> = [];
  for (const folder of folders) {
    const entries = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of entries) {
      if (!String.endsWith(".desktop")(entry)) continue;
      const text = yield* fs.readFileString(path.join(folder, entry)).pipe(Effect.orElseSucceed(() => ""));
      const field = (name: string) => Option.fromNullishOr(new RegExp(`^${name}=(.*)$`, "mu").exec(text)?.[1]);
      const exec = field("Exec");
      if (Option.isNone(exec)) continue;
      // The command without the field codes (%F, %U, …) the desktop puts files in with.
      const command = Array.filter(String.split(String.replace(exec.value, /%[a-zA-Z]/gu, ""), /\s+/u), (part) => part !== "");
      const binary = String.replace(command[0] ?? "", /^.*\//u, "");
      const editor = Option.orElse(byCommand(binary), () => byBundleId(String.replace(entry, /\.desktop$/u, "")));
      const ide = /^jetbrains-(idea|webstorm|fleet)/u.exec(entry)?.[1];
      const found = Option.orElse(editor, () => (ide === undefined ? Option.none() : Array.findFirst(known, (candidate) => candidate.id === (ide === "idea" ? "intellij" : ide))));
      if (Option.isSome(found)) editors.push({ id: found.value.id, name: Option.getOrElse(field("Name"), () => found.value.name), command });
    }
  }
  return editors;
});

/** Editors at their usual install paths on Windows. */
const windowsApps = (variable: Lookup) => Effect.gen(function* () {
  if (process.platform !== "win32") return [];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const roots = Array.getSomes([variable("LOCALAPPDATA"), variable("ProgramFiles")]);
  const editors: Array<Editor> = [];
  for (const editor of known) {
    for (const relative of editor.windows) {
      for (const root of roots) {
        const file = path.join(root, relative);
        if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) editors.push({ id: editor.id, name: editor.name, command: [file] });
      }
    }
  }
  return editors;
});

/** Where the remembered choice is. */
const choiceFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* home;
  return path.join(root, "editor.json");
});

const EditorJson = Schema.fromJsonString(Editor);

/** The choice remembered in the Minekube home, if any. */
const remembered = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* choiceFile;
  const text = yield* fs.readFileString(file);
  return yield* Schema.decodeEffect(EditorJson)(text);
}).pipe(Effect.option);

/** Remembers `editor` in the Minekube home, for the next `mk dev` too. */
export const remember = (editor: Editor) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const json = yield* Schema.encodeEffect(EditorJson)(editor);
    const file = yield* choiceFile;
    yield* fs.writeFileString(file, `${json}\n`);
  }).pipe(Effect.ignore);

/** What detection found: the editor to open without asking, if one says so, and every editor found, the first first. */
export interface Found {
  readonly chosen: Option.Option<Editor>;
  readonly all: ReadonlyArray<Editor>;
}

/** The editors on this machine, as the module's comment orders them. */
export const detect = Effect.gen(function* () {
  const variable = yield* environment;
  const choice = yield* remembered;
  const mac = yield* macApps(variable);
  const linux = yield* linuxApps(variable);
  const windows = yield* windowsApps(variable);
  const apps = [...mac, ...linux, ...windows];
  const decisive = Option.orElse(choice, () => Option.orElse(fromVariables(variable), () => fromTerminal({ variable, apps })));
  const candidates = [...Option.toArray(decisive), ...onPath(), ...apps];
  // One entry per editor, the first source that found it winning; an app's own name over the table's.
  const all = Array.dedupeWith(candidates, (a, b) => a.id === b.id);
  // An installed app shows under its own name, whichever source found its editor.
  const named = Array.map(all, (editor) => Option.match(Array.findFirst(apps, (app) => app.id === editor.id), { onNone: () => editor, onSome: (app) => ({ ...editor, name: app.name }) }));
  const chosen = Option.isSome(decisive)
    ? Array.findFirst(named, (editor) => editor.id === decisive.value.id)
    : named.length === 1
    ? Array.head(named)
    : Option.none<Editor>();
  return { chosen, all: named } satisfies Found;
});

/**
 * Opens `folder` in `editor`: says so, or why not. The editor is the person's, not `mk dev`'s: it runs in a process
 * group of its own, which nothing of `mk dev` waits for or stops, and outlives it. Its exit code is only looked at for
 * `peek`: a command that hands the folder to a running app (`code`, `open -b`) exits by then, and one that fails says
 * why; an editor that runs on in the foreground (`zed`, a JetBrains launcher) is opening.
 */
export const open = ({ editor, folder, peek = "5 seconds" }: { readonly editor: Editor; readonly folder: string; readonly peek?: Duration.Input }) =>
  Effect.gen(function* () {
    const [command, ...args] = editor.command;
    if (command === undefined) return `${editor.name} has no command to open it with`;
    // Handed over: it runs on after mk dev, however that ends.
    const code = yield* launch({ command: [command, ...args, folder], peek });
    return Option.match(code, {
      onNone: () => `Opening ${folder} in ${editor.name}`,
      onSome: (exit) => (exit === 0 ? `Opened ${folder} in ${editor.name}` : `${editor.name} did not open ${folder}: ${Array.join(editor.command, " ")} exited with code ${exit}`),
    });
  }).pipe(Effect.catch((why) => Effect.succeed(`${editor.name} did not open ${folder}: ${why}`)));

