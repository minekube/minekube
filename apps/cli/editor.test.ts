/**
 * The editor `mk dev`'s `e` key opens: which one the environment names, the choice it remembers, and that opening it
 * never stops it, however long it runs.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, type Layer, Option, Path, String } from "effect";
import * as Editor from "./editor.ts";

const lookup = (values: Readonly<Record<string, string>>): Editor.Lookup => (name) => Option.fromUndefinedOr(values[name]);

const alive = (pid: number) =>
  Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

// oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof BunServices.layer>>) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

describe("the editor found", () => {
  test("$VISUAL or $EDITOR names one with a window, without its wait flag; a terminal editor is none", () => {
    expect(Editor.fromVariables(lookup({ VISUAL: "code -w" }))).toEqual(Option.some({ id: "vscode", name: "Visual Studio Code", command: ["code"] }));
    expect(Editor.fromVariables(lookup({ EDITOR: "/usr/local/bin/cursor --wait" }))).toEqual(Option.some({ id: "cursor", name: "Cursor", command: ["/usr/local/bin/cursor"] }));
    expect(Editor.fromVariables(lookup({ EDITOR: "vim" }))).toEqual(Option.none());
    // $VISUAL first, and a terminal one there does not hide a windowed $EDITOR.
    expect(Option.map(Editor.fromVariables(lookup({ VISUAL: "nvim", EDITOR: "zed --wait" })), (editor) => editor.id)).toEqual(Option.some("zed"));
  });

  test("a terminal editor $VISUAL or $EDITOR names is the one mk dev's view gives the terminal to", () => {
    expect(Editor.terminalCommand(lookup({ EDITOR: "nvim" }))).toEqual(Option.some(["nvim"]));
    expect(Editor.terminalCommand(lookup({ VISUAL: "emacs -nw", EDITOR: "vi" }))).toEqual(Option.some(["emacs", "-nw"]));
    expect(Editor.terminalCommand(lookup({ VISUAL: "code -w", EDITOR: "vim" }))).toEqual(Option.none());
    expect(Editor.terminalCommand(lookup({}))).toEqual(Option.none());
  });

  test("the terminal's editor is the app installed on this machine, under the name it has here", () => {
    const apps: ReadonlyArray<Editor.Editor> = [{ id: "cursor", name: "Grok Build", command: ["open", "-b", "com.todesktop.230313mzl4w4u92"] }];
    expect(Editor.fromTerminal({ variable: lookup({ __CFBundleIdentifier: "com.todesktop.230313mzl4w4u92" }), apps })).toEqual(Option.some(apps[0]));
    // VS Code's forks all say TERM_PROGRAM=vscode; Cursor also says CURSOR_TRACE_ID.
    expect(Editor.fromTerminal({ variable: lookup({ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "x" }), apps })).toEqual(Option.some(apps[0]));
    // A bundle id of no editor names none.
    expect(Editor.fromTerminal({ variable: lookup({ __CFBundleIdentifier: "com.apple.Terminal" }), apps })).toEqual(Option.none());
  });

  test("an app is named as its menu bar and Dock name it, whatever its folder is called", () => {
    // Cursor installed as Grok Build.app names itself Cursor.
    expect(Editor.appName({ displayName: "Cursor", bundleName: "Cursor", folder: "Grok Build.app" })).toBe("Cursor");
    expect(Editor.appName({ displayName: "", bundleName: "Zed Preview", folder: "Zed.app" })).toBe("Zed Preview");
    expect(Editor.appName({ displayName: "", bundleName: "", folder: "Nova.app" })).toBe("Nova");
  });

  test("a remembered choice is the one chosen", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "editor-" });
      const zed: Editor.Editor = { id: "zed", name: "Zed", command: ["zed"] };
      const found = yield* Effect.andThen(Editor.remember(zed), Editor.detect).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home.
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home }))),
      );
      expect(found.chosen).toEqual(Option.some(zed));
      expect(found.all[0]?.id).toBe("zed");
    }).pipe(Effect.scoped)), 60_000);
});

describe("opening the editor", () => {
  test("never stops an editor that runs on in the foreground, after the peek and after mk dev's scope closed", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "editor-open-" });
      const pidFile = path.join(dir, "editor.pid");
      // As zed or a JetBrains launcher: it stays in the foreground with the folder open.
      const editor: Editor.Editor = { id: "fake", name: "FakeIDE", command: ["sh", "-c", `echo $$ > "$0"; exec sleep 30`, pidFile] };
      const said = yield* Effect.scoped(Editor.open({ editor, folder: dir, peek: "300 millis" }));
      expect(said).toBe(`Opening ${dir} in FakeIDE`);
      const written = yield* fs.readFileString(pidFile);
      const pid = Number.parseInt(String.trim(written), 10);
      // Longer than the peek, its scope long closed.
      yield* Effect.sleep("1 second");
      const running = yield* alive(pid);
      expect(running).toBe(true);
      yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
    }).pipe(Effect.scoped)), 20_000);

  test("says why an editor did not open: the code it exited with, or a command that is not there", () =>
    run(Effect.gen(function* () {
      const failing = yield* Editor.open({ editor: { id: "fake", name: "FakeIDE", command: ["sh", "-c", "exit 3"] }, folder: "/tmp/project" });
      expect(failing).toBe("FakeIDE did not open /tmp/project: sh -c exit 3 exited with code 3");
      const missing = yield* Editor.open({ editor: { id: "fake", name: "FakeIDE", command: ["/nonexistent/editor"] }, folder: "/tmp/project" });
      expect(missing).toStartWith("FakeIDE did not open /tmp/project: ");
      const quick = yield* Editor.open({ editor: { id: "fake", name: "FakeIDE", command: ["true"] }, folder: "/tmp/project" });
      expect(quick).toBe("Opened /tmp/project in FakeIDE");
    })), 20_000);
});
