/**
 * Where a new project goes and what it is called, so a person creates one with a name and Enter: never into the home
 * folder, a system folder or one with files, but into a visible projects folder, `~/Minekube/<name>` (MINEKUBE_PROJECTS
 * moves it), or the current folder when it is empty. And the projects `mk` created, which `mk` offers to open again.
 */
import { Array, Config, Effect, FileSystem, Option, Path, Schema, String } from "effect";
import { Prompt } from "effect/cli";
import { home } from "./installation.ts";

/** Files a folder may hold and still count as empty: those the system puts there on its own. */
const ignorable: ReadonlyArray<string> = [".DS_Store", "Thumbs.db", "desktop.ini"];

/** Folders under the home folder that hold a person's other files, never a project's. */
const personal: ReadonlyArray<string> = ["Desktop", "Downloads", "Documents", "Library", "Pictures", "Music", "Movies", "Videos", "Public", "Applications"];

/** Folders of the system, by their start. */
const system: ReadonlyArray<string> = ["/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/var", "/opt", "/private", "/dev", "/proc", "/sys", "/boot", "/Volumes", "/tmp", "/Windows", "/Program Files"];

/** Folders for temporary files, whose subfolders take a project (not they themselves). */
const temporary: ReadonlyArray<string> = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/var/tmp", "/private/var/tmp"];

/** What a folder is, for a new project: an empty one of the person's, one with files, or one no project belongs in. */
export type Folder =
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Project" }
  | { readonly _tag: "Files" }
  | { readonly _tag: "Unsuitable"; readonly what: string };

/** What `directory` is, from its `entries` (none if it does not exist), for a person whose home folder is `home`. */
export const folderKind = (given: { readonly directory: string; readonly home: string; readonly entries: ReadonlyArray<string> }): Folder => {
  const { directory, home: user, entries } = given;
  if (directory === "/" || directory === "") return { _tag: "Unsuitable", what: "the root folder" };
  if (directory === user) return { _tag: "Unsuitable", what: "your home folder" };
  const named = Array.findFirst(personal, (folder) => directory === `${user}/${folder}` || (folder === "Library" && String.startsWith(`${user}/Library/`)(directory)));
  if (Option.isSome(named)) return { _tag: "Unsuitable", what: `your ${named.value} folder` };
  const inHome = String.startsWith(`${user}/`)(directory);
  const inTemporary = Array.some(temporary, (folder) => String.startsWith(`${folder}/`)(directory));
  if (!inHome && !inTemporary && Array.some(system, (prefix) => directory === prefix || String.startsWith(`${prefix}/`)(directory))) return { _tag: "Unsuitable", what: "a system folder" };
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
export const defaultLocation = (given: { readonly name: string; readonly cwd: string; readonly here: Folder; readonly projects: string; readonly inside: boolean }) =>
  given.here._tag === "Empty"
    ? given.cwd
    : given.here._tag === "Files" && given.inside
    ? `${given.cwd}/${given.name}`
    : `${given.projects}/${given.name}`;

/** A path with the home folder as `~`, as a person reads it. */
export const tilde = ({ file, home: user }: { readonly file: string; readonly home: string }) => (file === user ? "~" : String.startsWith(`${user}/`)(file) ? `~${String.slice(user.length)(file)}` : file);

/** A path a person typed, `~` as their home folder, relative to `cwd`. */
export const expand = (given: { readonly text: string; readonly home: string; readonly cwd: string }) => {
  const trimmed = String.trim(given.text);
  const homed = trimmed === "~" ? given.home : String.startsWith("~/")(trimmed) ? `${given.home}${String.slice(1)(trimmed)}` : trimmed;
  return String.startsWith("/")(homed) ? homed : `${given.cwd}/${homed}`;
};

/** The person's home folder, and the projects folder, `~/Minekube` unless MINEKUBE_PROJECTS moves it. */
export const places = Effect.gen(function* () {
  const path = yield* Path.Path;
  const user = yield* Config.String("HOME").pipe(Config.withDefault(process.cwd()));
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
