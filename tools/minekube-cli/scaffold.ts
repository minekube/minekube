/**
 * Where a new project goes and what it is called, so a person creates one with a name and Enter: never into the home
 * folder, a system folder or one with files, but into a visible projects folder, `~/Minekube/<name>` (MINEKUBE_PROJECTS
 * moves it), or the current folder when it is empty. And the projects `mk` created, which `mk` offers to open again.
 */
import { Array, Config, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Prompt } from "effect/cli";
import { homedir } from "node:os";
import { home } from "./installation.ts";

/**
 * How this platform writes paths. On Windows \\ separates folders (/ works too), a path starts with a drive letter,
 * and the file system ignores case.
 */
export interface PathStyle {
  readonly separator: "/" | "\\";
  readonly windows: boolean;
}

export const posixPaths: PathStyle = { separator: "/", windows: false };
export const windowsPaths: PathStyle = { separator: "\\", windows: true };
const platformPaths = process.platform === "win32" ? windowsPaths : posixPaths;

/** A path in a form to compare with another: on Windows with \\ only, lowercase and no trailing \\. */
const comparable = (style: PathStyle, file: string) =>
  style.windows ? String.replace(/\\+$/, "")(String.toLowerCase(String.replaceAll("/", "\\")(file))) : file;

const same = (style: PathStyle, a: string, b: string) => comparable(style, a) === comparable(style, b);

/** Whether `file` is inside `folder`, at any depth. */
export const isInside = (given: { readonly file: string; readonly folder: string; readonly paths?: PathStyle }) => {
  const style = given.paths ?? platformPaths;
  return String.startsWith(`${comparable(style, given.folder)}${style.separator}`)(comparable(style, given.file));
};

const join = (style: PathStyle, folder: string, name: string) => (String.endsWith(style.separator)(folder) ? `${folder}${name}` : `${folder}${style.separator}${name}`);

/** Files a folder may hold and still count as empty: those the system puts there on its own. */
const ignorable: ReadonlyArray<string> = [".DS_Store", "Thumbs.db", "desktop.ini"];

/** Folders under the home folder that hold a person's other files, never a project's. */
const personal: ReadonlyArray<string> = ["Desktop", "Downloads", "Documents", "Library", "AppData", "Pictures", "Music", "Movies", "Videos", "Public", "Applications"];

/** Folders under the home folder whose subfolders are the system's or the apps', not the person's. */
const hidden: ReadonlyArray<string> = ["Library", "AppData"];

/** Folders of the system, by their start; on Windows on any drive. */
const system: ReadonlyArray<string> = ["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/var", "/opt", "/private", "/dev", "/proc", "/sys", "/boot", "/Volumes", "/tmp"];
const windowsSystem: ReadonlyArray<string> = ["\\Windows", "\\Program Files", "\\Program Files (x86)", "\\ProgramData"];

/** Folders for temporary files, whose subfolders take a project (not they themselves). Windows keeps them in AppData\\Local\\Temp. */
const temporary: ReadonlyArray<string> = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp", "/private/var/tmp"];

/** What a folder is, for a new project: an empty one of the person's, one with files, or one no project belongs in. */
export type Folder =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Project" }
  | { readonly _tag: "Files" }
  | { readonly _tag: "Unsuitable"; readonly what: string };

/** Whether `directory` is the root of a file system: `/`, or on Windows a drive (`C:\\`) or a share (`\\\\server\\share`). */
const isRoot = (style: PathStyle, directory: string) =>
  directory === "" || directory === "/" || (style.windows && (/^[a-z]:[\\/]?$/i.test(directory) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/.test(directory)));

/** What `directory` is, from its `entries` (none if it does not exist), for a person whose home folder is `home`. */
export const folderKind = (given: { readonly directory: string; readonly home: string; readonly entries: ReadonlyArray<string>; readonly paths?: PathStyle }): Folder => {
  const { directory, home: user, entries } = given;
  const style = given.paths ?? platformPaths;
  if (isRoot(style, directory)) return { _tag: "Unsuitable", what: "the root folder" };
  if (same(style, directory, user)) return { _tag: "Unsuitable", what: "your home folder" };
  // Temporary folders take a project in a folder of their own: on Windows they are in AppData, which takes none.
  const inTemporary = style.windows
    ? isInside({ file: directory, folder: join(style, user, "AppData\\Local\\Temp"), paths: style })
    : Array.some(temporary, (folder) => isInside({ file: directory, folder, paths: style }));
  const named = inTemporary ? Option.none<string>() : Array.findFirst(personal, (folder) => {
    const place = join(style, user, folder);
    return same(style, directory, place) || (Array.contains(hidden, folder) && isInside({ file: directory, folder: place, paths: style }));
  });
  if (Option.isSome(named)) return { _tag: "Unsuitable", what: `your ${named.value} folder` };
  const inHome = isInside({ file: directory, folder: user, paths: style });
  // On Windows a system folder is one on any drive: C:\\Windows as D:\\Windows.
  const onDrive = style.windows ? String.replace(/^[a-z]:/i, "")(directory) : directory;
  const systemFolders = style.windows ? windowsSystem : system;
  if (!inHome && !inTemporary && Array.some(systemFolders, (prefix) => same(style, onDrive, prefix) || isInside({ file: onDrive, folder: prefix, paths: style }))) {
    return { _tag: "Unsuitable", what: "a system folder" };
  }
  if (Array.some(entries, (entry) => entry === "vite.config.ts" || entry === "vite.config.mts")) return { _tag: "Project" };
  return Array.every(entries, (entry) => Array.contains(ignorable, entry)) ? { _tag: "Empty" } : { _tag: "Files" };
};

/** A project and network name from any text: lowercase letters, digits and -, at most 48 characters. */
export const projectName = (text: string) => {
  const name = String.replace(String.replaceAll(String.toLowerCase(text), /[^a-z0-9-]+/g, "-"), /^-+|-+$/g, "");
  return String.slice(name, 0, 48);
};

/** The first of `base`, `base-2`, `base-3`, ... that `taken` does not hold. */
export const freeName = ({ base, taken }: { readonly base: string; readonly taken: (name: string) => boolean }) => {
  let count = 1;
  let name = base;
  while (taken(name)) {
    count += 1;
    name = `${base}-${count}`;
  }
  return name;
};

/**
 * The folder a new project `name` goes to by default: the current one when it is empty and suitable; inside it when it
 * holds other files and `inside` says so (`mk dev` in a folder of the person's); else the projects folder.
 */
export const defaultLocation = (given: { readonly name: string; readonly cwd: string; readonly here: Folder; readonly projects: string; readonly inside: boolean; readonly paths?: PathStyle }) => {
  const style = given.paths ?? platformPaths;
  return given.here._tag === "Empty"
    ? given.cwd
    : given.here._tag === "Files" && given.inside
    ? join(style, given.cwd, given.name)
    : join(style, given.projects, given.name);
};

/** A path with the home folder as `~`, as a person reads it. */
export const tilde = ({ file, home: user, paths }: { readonly file: string; readonly home: string; readonly paths?: PathStyle }) => {
  const style = paths ?? platformPaths;
  if (same(style, file, user)) return "~";
  return isInside({ file, folder: user, paths: style }) ? `~${String.slice(String.replace(/[\\/]+$/, "")(user).length)(file)}` : file;
};

/** A path a person typed, `~` as their home folder, relative to `cwd`; on Windows `\\x` is on the drive of `cwd`. */
export const expand = (given: { readonly text: string; readonly home: string; readonly cwd: string; readonly paths?: PathStyle }) => {
  const style = given.paths ?? platformPaths;
  const trimmed = String.trim(given.text);
  const homeRelative = /^~[\\/]/.test(trimmed) && (style.windows || String.startsWith("~/")(trimmed));
  const homed = trimmed === "~" ? given.home : homeRelative ? join(style, given.home, String.slice(2)(trimmed)) : trimmed;
  if (!style.windows) return String.startsWith("/")(homed) ? homed : join(style, given.cwd, homed);
  if (/^[a-z]:[\\/]/i.test(homed) || /^[\\/]{2}/.test(homed)) return homed;
  if (/^[\\/]/.test(homed)) return `${String.slice(0, 2)(given.cwd)}${homed}`;
  return join(style, given.cwd, homed);
};

/** The person's home folder, and the projects folder, `~/Minekube` unless MINEKUBE_PROJECTS moves it. */
export const places = Effect.gen(function* () {
  const path = yield* Path.Path;
  const user = homedir();
  const projects = yield* Config.String("MINEKUBE_PROJECTS").pipe(Config.withDefault(path.join(user, "Minekube")));
  return { home: user, projects: path.resolve(projects), cwd: process.cwd() };
});

/** What `directory` is for a new project, read from disk; a folder that cannot be read counts as one with files. */
export const folderAt = Effect.fn("folderAt")(function* (directory: string) {
  const { home: user } = yield* places;
  return yield* readFolder({ directory, home: user });
});

const readFolder = Effect.fn("readFolder")(function* ({ directory, home: user }: { readonly directory: string; readonly home: string }) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false));
  const entries = exists ? yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => ["?"])) : [];
  return folderKind({ directory, home: user, entries });
});

/** The name and folder `mk` suggests for a new project, as `askForProject` offers them. */
export const suggestion = Effect.fn("suggestion")(function* (options: { readonly inside: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const where = yield* places;
  const here = yield* folderAt(where.cwd);
  const existing = yield* fs.readDirectory(here._tag === "Files" && options.inside ? where.cwd : where.projects).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const fromFolder = projectName(path.basename(where.cwd));
  const name = here._tag === "Empty" && fromFolder !== "" ? fromFolder : freeName({ base: "my-game", taken: (taken) => Array.contains(existing, taken) });
  return { where, here, name, directory: defaultLocation({ name, cwd: where.cwd, here, projects: where.projects, inside: options.inside }) };
});

/**
 * Asks a person for a new project's name, then its folder, each with a default to take with Enter: the name from the
 * current folder when it is empty, else a free `my-game`. Returns the name and the folder, which is empty or new.
 */
export const askForProject = Effect.fn("askForProject")(function* (options: { readonly inside: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { where, here, name: suggested } = yield* suggestion(options);
  const name = yield* Prompt.String({
    message: "Name of the game",
    default: suggested,
    validate: (text) => (projectName(text) === "" ? Effect.fail("Use letters, digits and -") : Effect.succeed(projectName(text))),
  });
  const location = defaultLocation({ name, cwd: where.cwd, here, projects: where.projects, inside: options.inside });
  const chosen = yield* Prompt.String({
    message: "Where",
    default: tilde({ file: location, home: where.home }),
    validate: (text) =>
      readFolder({ directory: expand({ text, ...where }), home: where.home }).pipe(
        Effect.flatMap((folder) =>
          folder._tag === "Empty"
            ? Effect.succeed(text)
            : Effect.fail(folder._tag === "Unsuitable" ? `That is ${folder.what}; choose a folder for the project` : "That folder has files; choose a new or empty one")
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  });
  return { name, directory: expand({ text: chosen, ...where }) };
});

const KnownProjects = Schema.fromJsonString(Schema.Array(Schema.String));

/** Where `mk` lists the projects it created, in the Minekube home. */
const knownFile = Effect.map(Effect.all([home, Path.Path], { concurrency: 1 }), ([directory, path]) => path.join(directory, "projects.json"));

/** The projects `mk` created that are still there, newest first. */
export const knownProjects = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* knownFile;
  const listed = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeEffect(KnownProjects)), Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return yield* Effect.filter(listed, (directory) => fs.exists(path.join(directory, "vite.config.ts")).pipe(Effect.orElseSucceed(() => false)));
});

/** Adds `directory` to the projects `mk` knows, first, keeping at most 20 that are still there. Never fails. */
export const rememberProject = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* knownFile;
    const known = yield* knownProjects;
    const kept = Array.take([directory, ...Array.filter(known, (other) => other !== directory)], 20);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, `${yield* Schema.encodeEffect(KnownProjects)(kept)}\n`);
  }).pipe(Effect.ignore);
