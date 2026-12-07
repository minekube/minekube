/**
 * The first hour as decisions: which folders take a new project and where it goes by default, what to run next from
 * where a person stands, the menu's choices with their commands, and the menu itself driven by keys.
 */
import { joinAddress } from "./addresses.ts";
import { describe, expect, test } from "bun:test";
import { Array, type Cause, Effect, Option, Queue, Terminal } from "effect";
import { Prompt } from "effect/cli";
import { BunServices } from "@effect/platform-bun";
import { errorText } from "./help.ts";
import { afterInit, afterNetworkCreate, nextLines, type State, statusSteps } from "./next.ts";
import { defaultLocation, expand, folderKind, freeName, posixPaths, projectName, tilde, windowsPaths } from "./scaffold.ts";
import { choices, menuTitles } from "./start.ts";

const home = "/Users/ada";

describe("folderKind", () => {
  const kind = (directory: string, entries: ReadonlyArray<string> = []) => folderKind({ directory, home, entries, paths: posixPaths })._tag;

  test("the home folder, the root, Desktop, Downloads and system folders take no project", () => {
    for (const directory of ["/", home, `${home}/Desktop`, `${home}/Downloads`, `${home}/Documents`, `${home}/Library/Caches/x`, "/usr/local/games", "/etc"]) {
      expect({ directory, kind: kind(directory) }).toEqual({ directory, kind: "Unsuitable" });
    }
  });

  test("says which folder it is", () => {
    expect(folderKind({ directory: `${home}/Downloads`, home, entries: [], paths: posixPaths })).toEqual({ _tag: "Unsuitable", what: "your Downloads folder" });
  });

  test("an empty folder of the person's, or a new one, takes one; system files do not count", () => {
    expect(kind(`${home}/Downloads/testgame`)).toBe("Empty");
    expect(kind(`${home}/code/parkour`, [".DS_Store"])).toBe("Empty");
    expect(kind("/tmp/parkour")).toBe("Empty");
    expect(kind("/private/var/folders/x/T/game")).toBe("Empty");
  });

  test("a folder with files, or a project", () => {
    expect(kind(`${home}/code`, ["notes.txt"])).toBe("Files");
    expect(kind(`${home}/code/parkour`, ["package.json", "vite.config.ts"])).toBe("Project");
  });
});

describe("defaultLocation", () => {
  const given = { name: "parkour", cwd: `${home}/code`, projects: `${home}/Minekube`, paths: posixPaths };

  test("the current folder when it is empty", () => {
    expect(defaultLocation({ ...given, here: { _tag: "Empty" }, inside: false })).toBe(`${home}/code`);
  });

  test("the projects folder from a bad or full folder", () => {
    expect(defaultLocation({ ...given, cwd: home, here: { _tag: "Unsuitable", what: "your home folder" }, inside: true })).toBe(`${home}/Minekube/parkour`);
    expect(defaultLocation({ ...given, here: { _tag: "Files" }, inside: false })).toBe(`${home}/Minekube/parkour`);
  });

  test("a new folder inside one with files, for mk dev there", () => {
    expect(defaultLocation({ ...given, here: { _tag: "Files" }, inside: true })).toBe(`${home}/code/parkour`);
  });
});

describe("names and paths", () => {
  test("a project name from any text", () => {
    expect(projectName("My Game!")).toBe("my-game");
    expect(projectName("--")).toBe("");
  });

  test("the first free name", () => {
    expect(freeName({ base: "my-game", taken: (name) => name === "my-game" || name === "my-game-2" })).toBe("my-game-3");
  });

  test("~ both ways", () => {
    expect(tilde({ file: `${home}/Minekube/x`, home, paths: posixPaths })).toBe("~/Minekube/x");
    expect(expand({ text: "~/Minekube/x", home, cwd: "/tmp", paths: posixPaths })).toBe(`${home}/Minekube/x`);
    expect(expand({ text: "x", home, cwd: "/tmp", paths: posixPaths })).toBe("/tmp/x");
  });
});

describe("paths on Windows", () => {
  const user = "C:\\Users\\Ada";
  const paths = windowsPaths;
  const kind = (directory: string) => folderKind({ directory, home: user, entries: [], paths })._tag;

  test("drives, the home folder, its personal folders, AppData and the system's take no project, in any case", () => {
    for (const directory of ["C:\\", "D:", "\\\\server\\share", user, "c:\\users\\ada\\", `${user}\\Desktop`, `${user}\\Documents`, `${user}\\AppData\\Local\\x`, "C:\\Windows\\System32", "D:\\Program Files\\Game", "C:\\ProgramData"]) {
      expect({ directory, kind: kind(directory) }).toEqual({ directory, kind: "Unsuitable" });
    }
  });

  test("a folder of the person's, or one on another drive, takes one", () => {
    expect(kind(`${user}\\Minekube\\parkour`)).toBe("Empty");
    expect(kind(`${user}/code/parkour`)).toBe("Empty");
    expect(kind("D:\\games\\parkour")).toBe("Empty");
    expect(kind(`${user}\\AppData\\Local\\Temp\\mk-test\\parkour`)).toBe("Empty");
  });

  test("~ both ways, with either separator", () => {
    expect(tilde({ file: `${user}\\Minekube\\x`, home: user, paths })).toBe("~\\Minekube\\x");
    expect(tilde({ file: "c:\\users\\ada", home: user, paths })).toBe("~");
    expect(expand({ text: "~\\Minekube\\x", home: user, cwd: "D:\\code", paths })).toBe(`${user}\\Minekube\\x`);
    expect(expand({ text: "~/Minekube/x", home: user, cwd: "D:\\code", paths })).toBe(`${user}\\Minekube/x`);
  });

  test("relative to the current folder, its drive, or absolute", () => {
    expect(expand({ text: "x", home: user, cwd: "D:\\code", paths })).toBe("D:\\code\\x");
    expect(expand({ text: "\\games\\x", home: user, cwd: "D:\\code", paths })).toBe("D:\\games\\x");
    expect(expand({ text: "E:\\x", home: user, cwd: "D:\\code", paths })).toBe("E:\\x");
    expect(expand({ text: "\\\\server\\share\\x", home: user, cwd: "D:\\code", paths })).toBe("\\\\server\\share\\x");
  });

  test("a new project in the projects folder", () => {
    expect(defaultLocation({ name: "parkour", cwd: user, here: { _tag: "Unsuitable", what: "your home folder" }, projects: `${user}\\Minekube`, inside: false, paths })).toBe(`${user}\\Minekube\\parkour`);
  });
});

const nobody: State = {
  api: "https://api.example.com",
  account: Option.none(),
  networks: Option.none(),
  domain: Option.some("example.net"),
  hub: Option.some("play.example.net"),
  project: Option.none(),
  projects: [],
  localStack: false,
};
const commands = (state: State) => Array.map(statusSteps(state), ({ command }) => command);

describe("next steps", () => {
  test("logged out: log in, or create a game", () => {
    expect(commands(nobody)).toEqual(["mk login", "mk dev --init <folder>"]);
  });

  test("logged in without a network: create one first", () => {
    expect(commands({ ...nobody, account: Option.some("Notch"), networks: Option.some([]) })).toEqual(["mk network create <name>", "mk dev --init <folder>"]);
  });

  test("known projects are offered again, at most four steps", () => {
    const state = { ...nobody, account: Option.some("Notch"), networks: Option.some(["parkour"]), projects: ["~/Minekube/a", "~/Minekube/b", "~/Minekube/c"] };
    expect(commands(state)).toEqual(["mk dev ~/Minekube/a", "mk dev ~/Minekube/b", "mk dev --init <folder>"]);
  });

  test("in a project: play it, then put it online", () => {
    const project = Option.some({ directory: "/x", targets: ["prod"], missing: [] });
    expect(commands({ ...nobody, account: Option.some("Notch"), networks: Option.some(["x"]), project })).toEqual(["mk dev", "mk deploy"]);
    expect(commands({ ...nobody, project })).toEqual(["mk dev", "mk login"]);
  });

  test("one command each, never a chain", () => {
    for (const step of [...afterNetworkCreate("parkour"), ...afterInit({ directory: `${home}/Minekube/x`, cwd: home, home })]) expect(step.command).not.toContain("&&");
    expect(afterInit({ directory: `${home}/code/x`, cwd: `${home}/code`, home })[0]?.command).toBe("mk dev x");
    expect(afterInit({ directory: `${home}/code/x`, cwd: `${home}/code/x`, home })[0]?.command).toBe("mk dev");
  });

  test("printed under Next:, the commands aligned", () => {
    expect(nextLines({ steps: [{ command: "mk dev", does: "a" }, { command: "mk deploy", does: "b" }], color: false })).toEqual(["", "Next:", "  mk dev      a", "  mk deploy   b"]);
  });
});

describe("the menu", () => {
  const options = choices({ state: nobody, create: "~/Minekube/my-game" });

  test("its choices, each with the command it runs", () => {
    expect(Array.map(options, ({ title, command }) => [title, Option.getOrElse(command, () => "")])).toEqual([
      ["Log in", "mk login"],
      ["Create a new game", "mk dev --init ~/Minekube/my-game"],
      ["Play", "play.example.net"],
      ["Nothing now", ""],
    ]);
  });

  test("in a project, the parts it lacks, each with mk add", () => {
    const project = Option.some({ directory: "/x", targets: [], missing: ["proxy" as const] });
    const titles = Array.map(choices({ state: { ...nobody, account: Option.some("Notch"), project }, create: "~/Minekube/my-game" }), ({ title, command }) => [title, Option.getOrElse(command, () => "")]);
    expect(titles).toContainEqual(["Add proxy code for your network", "mk add proxy"]);
  });

  test("the commands in a column, dropped below 60 columns", () => {
    expect(Array.map(menuTitles({ choices: options, columns: 80, color: false }), ({ title }) => title)[1]).toBe("Create a new game   mk dev --init ~/Minekube/my-game");
    expect(Array.map(menuTitles({ choices: options, columns: 59, color: false }), ({ title }) => title)[1]).toBe("Create a new game");
  });

  test("goes where the arrow keys point", () => {
    const key = (name: string) => ({ input: Option.none(), key: { name, ctrl: false, meta: false, shift: false } });
    const terminal = Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die("unused"),
      readInput: Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
        yield* Queue.offerAll(queue, [key("down"), key("down"), key("return")]);
        return queue;
      }),
      readLine: Effect.die("unused"),
      display: () => Effect.void,
    });
    return Effect.runPromise(
      Prompt.Select({ message: "What do you want to do next?", choices: menuTitles({ choices: options, columns: 80, color: false }) }).pipe(
        // The fake terminal over Bun's: the prompt reads its keys from it.
        Effect.provideService(Terminal.Terminal, terminal),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
        Effect.provide(BunServices.layer),
        Effect.map((picked) => expect(picked).toBe("play")),
      ),
    );
  });
});

describe("errorText", () => {
  test("a wrong command with what was meant, on one line", () => {
    expect(errorText({ message: "Unknown subcommand \"lss\" for \"mk network\"\n\n  Did you mean this?\n    ls", suggestions: ["ls"] })).toBe("Unknown subcommand \"lss\" for \"mk network\". Did you mean ls?");
  });
});

describe("joinAddress", () => {
  test("is <network>.<domain>, with the relay's port of the dev slot whose local API it is", () => {
    expect(joinAddress({ network: "play", domain: Option.some("g.minekube.net"), api: "https://api.minekube.com" })).toBe("play.g.minekube.net");
    expect(joinAddress({ network: "play", domain: Option.some("localhost"), api: "http://localhost:4776" })).toBe("play.localhost");
    expect(joinAddress({ network: "play", domain: Option.some("localhost"), api: "http://localhost:5176" })).toBe("play.localhost:25965");
    expect(joinAddress({ network: "play", domain: Option.none(), api: "http://localhost:5176" })).toBe("play");
  });
});
