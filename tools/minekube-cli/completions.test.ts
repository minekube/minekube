/**
 * Where `mk completions install` puts the script: the shell `$SHELL` names, and zsh's folder.
 */
import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { shellOf, zshDirectory } from "./completions.ts";

describe("shellOf", () => {
  test("the shells mk completes in, by $SHELL's last part", () => {
    expect(shellOf("/bin/zsh")).toEqual(Option.some("zsh"));
    expect(shellOf("/opt/homebrew/bin/fish")).toEqual(Option.some("fish"));
    expect(shellOf("bash")).toEqual(Option.some("bash"));
    expect(shellOf("/bin/tcsh")).toEqual(Option.none());
    expect(shellOf("")).toEqual(Option.none());
  });
});

describe("zshDirectory", () => {
  const home = "/Users/ada";

  test("the first writable folder of the user's in fpath", () => {
    const fpath = ["/usr/share/zsh/functions", "/Users/ada/.oh-my-zsh/plugins/git", "/Users/ada/.zfunc"];
    expect(zshDirectory({ fpath, home, writable: (directory) => directory === "/Users/ada/.zfunc" })).toEqual({ directory: "/Users/ada/.zfunc", inPath: true });
  });

  test("else ~/.zsh/completions, which the user adds", () => {
    expect(zshDirectory({ fpath: ["/usr/share/zsh/functions"], home, writable: () => true })).toEqual({ directory: "/Users/ada/.zsh/completions", inPath: false });
  });
});
