/**
 * Who `mk` prints for: the order of the rules that decide it, the opt-out, and what each audience gets at a terminal
 * and off one; and text wrapped between words only.
 */
import { describe, expect, test } from "bun:test";
import { Array, ConfigProvider, Effect, Layer, Option, Stdio, Terminal } from "effect";
import { detect, make, outputFlag, wrap } from "./output.ts";

const lookup = (env: Record<string, string>) => (variable: string) => Option.fromUndefinedOr(env[variable]);
const audience = (env: Record<string, string>, flag: Option.Option<"human" | "agent"> = Option.none()) => detect({ flag, lookup: lookup(env) });

describe("detect", () => {
  test("a person without any marker", () => {
    expect(audience({}).audience).toBe("human");
  });

  test("--output, then MK_OUTPUT, decide over every marker", () => {
    expect(audience({ CLAUDECODE: "1", MK_OUTPUT: "agent" }, Option.some("human")).audience).toBe("human");
    expect(audience({ CLAUDECODE: "1", MK_OUTPUT: "human" }).audience).toBe("human");
    expect(audience({ MK_OUTPUT: "agent" }).audience).toBe("agent");
  });

  test("AI_AGENT and AGENT name the agent", () => {
    expect(audience({ AI_AGENT: "claude-code_2_agent" })).toMatchObject({ audience: "agent", agent: Option.some("claude-code_2_agent") });
    expect(audience({ AGENT: "goose" })).toMatchObject({ audience: "agent", agent: Option.some("goose") });
  });

  test("0, false, no and off opt out, before any marker", () => {
    for (const value of ["0", "false", "no", "off", "OFF"]) {
      expect(audience({ AI_AGENT: value, CLAUDECODE: "1" }).audience).toBe("human");
      expect(audience({ AGENT: value }).audience).toBe("human");
    }
  });

  test("the markers of known agents", () => {
    expect(audience({ CLAUDECODE: "1" })).toMatchObject({ audience: "agent", agent: Option.some("claude") });
    expect(audience({ CLAUDE_CODE_ENTRYPOINT: "cli" }).agent).toEqual(Option.some("claude"));
    expect(audience({ CODEX_SANDBOX: "seatbelt" }).agent).toEqual(Option.some("codex"));
    expect(audience({ CURSOR_AGENT: "1" }).agent).toEqual(Option.some("cursor-cli"));
    expect(audience({ GEMINI_CLI: "1" }).agent).toEqual(Option.some("gemini"));
  });

  test("a marker with a value counts only with that value", () => {
    expect(audience({ CURSOR_EXTENSION_HOST_ROLE: "agent-exec" }).audience).toBe("agent");
    expect(audience({ CURSOR_EXTENSION_HOST_ROLE: "user" }).audience).toBe("human");
    expect(audience({ OPENCODE: "0" }).audience).toBe("human");
  });

  test("markers a person's own terminal has count for nothing", () => {
    expect(audience({ CURSOR_TRACE_ID: "abc", REPL_ID: "x", COPILOT_GITHUB_TOKEN: "t" }).audience).toBe("human");
  });
});

describe("outputFlag", () => {
  test("reads --output in both forms, the last one winning, never after --", () => {
    expect(outputFlag(["dev", "--output", "agent"])).toEqual(Option.some("agent"));
    expect(outputFlag(["--output=human", "--help"])).toEqual(Option.some("human"));
    expect(outputFlag(["--output=human", "--output", "agent"])).toEqual(Option.some("agent"));
    expect(outputFlag(["server", "exec", "--", "--output", "agent"])).toEqual(Option.none());
    expect(outputFlag(["--output", "json"])).toEqual(Option.none());
  });
});

/** The output `mk` makes for `args` with this environment and terminal. */
const outputFor = (env: Record<string, string>, terminal: { readonly stdout: boolean; readonly stdin: boolean; readonly columns: number }, args: ReadonlyArray<string> = []) =>
  Effect.runSync(make(args).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each case is an entry point with its own terminal.
    Effect.provide([
      Stdio.layerTest({ stdoutIsTerminal: Effect.succeed(terminal.stdout), stdinIsTerminal: Effect.succeed(terminal.stdin) }),
      Layer.succeed(Terminal.Terminal, Terminal.make({
        columns: Effect.succeed(terminal.columns),
        rows: Effect.succeed(24),
        size: Effect.die("unused"),
        readInput: Effect.die("unused"),
        readLine: Effect.die("unused"),
        display: () => Effect.void,
      })),
    ]),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
  ));

const tty = { stdout: true, stdin: true, columns: 120 };
const pipe = { stdout: false, stdin: false, columns: 0 };

describe("make", () => {
  test("a person at a terminal: color, prompts, the terminal's width", () => {
    expect(outputFor({}, tty)).toMatchObject({ audience: "human", color: true, interactive: true, width: 120 });
  });

  test("a pipe: no color, no prompts, COLUMNS or 80", () => {
    expect(outputFor({}, pipe)).toMatchObject({ audience: "human", color: false, interactive: false, width: 80 });
    expect(outputFor({ COLUMNS: "100" }, pipe).width).toBe(100);
  });

  test("NO_COLOR wins over FORCE_COLOR, which colors a pipe", () => {
    expect(outputFor({ NO_COLOR: "1" }, tty).color).toBe(false);
    expect(outputFor({ NO_COLOR: "1", FORCE_COLOR: "1" }, tty).color).toBe(false);
    expect(outputFor({ FORCE_COLOR: "1" }, pipe).color).toBe(true);
    expect(outputFor({ FORCE_COLOR: "0" }, pipe).color).toBe(false);
  });

  test("an agent gets neither color nor prompts, even at a terminal", () => {
    expect(outputFor({ CLAUDECODE: "1", FORCE_COLOR: "1" }, tty)).toMatchObject({ audience: "agent", color: false, interactive: false });
    expect(outputFor({}, tty, ["--output", "agent"]).audience).toBe("agent");
  });
});

describe("wrap", () => {
  test("breaks between words only, within the width", () => {
    const lines = wrap({ text: "Build the bundles vite.config.ts names and install each where its platform runs on this machine.", columns: 30 });
    expect(Array.every(lines, (line) => line.length <= 30)).toBe(true);
    expect(Array.join(lines, " ")).toBe("Build the bundles vite.config.ts names and install each where its platform runs on this machine.");
  });

  test("a word longer than a line keeps a line of its own", () => {
    expect(wrap({ text: "see https://minekube.com/cli/#mk-instances-list now", columns: 20 })).toEqual(["see", "https://minekube.com/cli/#mk-instances-list", "now"]);
  });

  test("indents the lines after the first", () => {
    expect(wrap({ text: "alpha beta gamma delta epsilon", columns: 30, indent: 8 })).toEqual(["alpha beta gamma delta", "        epsilon"]);
  });
});
