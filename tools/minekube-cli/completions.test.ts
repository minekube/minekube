/**
 * Where `mk completions install` puts the script: the shell `$SHELL` names, and zsh's folder.
 */
import { describe, expect, test } from "bun:test";
import { Option, String } from "effect";
import { ownModules, profileLine, shellFor, shellOf, withoutProfileLine, withProfileLine, zshDirectory } from "./completions.ts";

describe("shellOf", () => {
  test("the shells mk completes in, by $SHELL's last part", () => {
    expect(shellOf("/bin/zsh")).toEqual(Option.some("zsh"));
    expect(shellOf("/opt/homebrew/bin/fish")).toEqual(Option.some("fish"));
    expect(shellOf("bash")).toEqual(Option.some("bash"));
    expect(shellOf("/bin/tcsh")).toEqual(Option.none());
    expect(shellOf("")).toEqual(Option.none());
  });

  test("pwsh is PowerShell, with or without .exe", () => {
    expect(shellOf("/usr/local/bin/pwsh")).toEqual(Option.some("powershell"));
    expect(shellOf("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toEqual(Option.some("powershell"));
  });

  test("PowerShell on Windows, which sets no $SHELL; Git Bash sets it", () => {
    expect(shellFor({ variable: "", platform: "win32" })).toEqual(Option.some("powershell"));
    expect(shellFor({ variable: "/usr/bin/bash", platform: "win32" })).toEqual(Option.some("bash"));
    expect(shellFor({ variable: "", platform: "darwin" })).toEqual(Option.none());
  });
});

test("each PowerShell mk asks runs without the PSModulePath pwsh gives the processes it starts, whatever its case", () => {
  expect(ownModules({ Path: "C:\\bin", PSModulePath: "C:\\pwsh\\Modules", TEMP: "C:\\t" })).toEqual({ Path: "C:\\bin", TEMP: "C:\\t" });
  expect(ownModules({ psmodulepath: "x", PSMODULEPATH: "y", HOME: "/h" })).toEqual({ HOME: "/h" });
});

describe("the PowerShell profile line", () => {
  test("calls no cmdlet, so it loads where PowerShell cannot load its modules", () => {
    // A cmdlet is Verb-Noun; outside the core, Windows PowerShell started from pwsh cannot load it.
    expect(String.match(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/)(profileLine)).toEqual(Option.none());
    expect(profileLine).toStartWith('. "$PSScriptRoot/mk-completions.ps1" #');
  });

  test("is added once, at the end, in the profile's line endings", () => {
    expect(withProfileLine("Import-Module posh-git\r\n")).toBe(`Import-Module posh-git\r\n${profileLine}\r\n`);
    expect(withProfileLine("Set-Alias g git")).toBe(`Set-Alias g git\n${profileLine}\n`);
    const once = withProfileLine("Set-Alias g git\n");
    expect(withProfileLine(once)).toBe(once);
  });

  test("is removed, and the rest of the profile stays as it was", () => {
    const profile = "Import-Module posh-git\r\nSet-Alias g git\r\n";
    expect(withoutProfileLine(withProfileLine(profile))).toBe(profile);
    // Lines a person added in another editor keep their own endings, and the line goes from among them.
    expect(withoutProfileLine(`a\r\nb\n${profileLine}\r\nc`)).toBe("a\r\nb\nc");
    // a profile that held only the line is left empty, which mk completions uninstall then removes
    expect(withoutProfileLine(withProfileLine(""))).toBe("");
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
