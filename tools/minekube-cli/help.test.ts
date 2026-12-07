/**
 * `mk`'s help as a person and an agent read it: every command has a summary that fits the list, every line of a
 * person's help fits the terminal, and an agent's help holds the detail a person's leaves for later.
 */
import { describe, expect, test } from "bun:test";
import { Array, Option, String } from "effect";
import { CommandSpec, type HelpDoc } from "effect/cli";
import { Context } from "effect";
import { command } from "./commands.ts";
import { builtInFlags, formatter, summaryLimit } from "./help.ts";
import type { Output } from "./output.ts";

/** Every command path under `mk`, `mk` itself first. */
const paths = (path: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
  const spec = CommandSpec.resolve(command, path);
  if (Option.isNone(spec)) return [];
  return [path, ...Array.flatMap(spec.value.subcommands, (sub) => paths([...path, sub.name]))];
};

const all = paths([command.name]);

/** The help `mk <path> --help` prints for `output`, from the same document Effect hands the formatter. */
const helpFor = (path: ReadonlyArray<string>, output: typeof Output.Service) => {
  const doc: HelpDoc.HelpDoc = {
    description: "",
    usage: `${Array.join(path, " ")} [flags]`,
    flags: [],
    annotations: Context.empty(),
    commandPath: path,
  };
  return formatter({ command, output }).formatHelpDoc(doc);
};

const person = (width: number): typeof Output.Service => ({ audience: "human", agent: Option.none(), color: false, interactive: true, width });
const agent: typeof Output.Service = { audience: "agent", agent: Option.some("claude"), color: false, interactive: false, width: 80 };

describe("summaries", () => {
  test(`every command has one, at most ${summaryLimit} characters, without a closing period`, () => {
    for (const path of Array.drop(all, 1)) {
      const spec = CommandSpec.resolve(command, path).pipe(Option.getOrThrow);
      const name = Array.join(path, " ");
      expect({ name, summary: spec.shortDescription }).toEqual({ name, summary: expect.any(globalThis.String) });
      expect({ name, length: (spec.shortDescription ?? "").length <= summaryLimit }).toEqual({ name, length: true });
      expect({ name, period: String.endsWith(spec.shortDescription ?? "", ".") }).toEqual({ name, period: false });
    }
  });

  test("every description is whole sentences", () => {
    for (const path of Array.drop(all, 1)) {
      const spec = CommandSpec.resolve(command, path).pipe(Option.getOrThrow);
      expect({ path, period: String.endsWith(spec.description ?? "", ".") }).toEqual({ path, period: true });
    }
  });
});

describe("a person's help", () => {
  for (const width of [80, 120]) {
    test(`fits ${width} columns, but for a word longer than a line`, () => {
      for (const path of all) {
        for (const line of String.split(helpFor(path, person(width)), "\n")) {
          if (line.length > width) expect({ path, line }).toEqual({ path, line: expect.stringMatching(/^\s*\S+$/) });
        }
      }
    });
  }

  test("lists the commands by task, with the rare global flags on one line", () => {
    const root = helpFor([command.name], person(80));
    for (const heading of ["DEVELOP", "SHIP", "NETWORKS", "ACCOUNT", "LOCAL SERVICES", "GET STARTED"]) expect(root).toContain(`\n${heading}\n`);
    expect(root).toContain("Also: --log-level <level>, --completions <shell>, --wizard.");
    expect(root).not.toContain("choices");
    expect(root).not.toContain("instances list");
  });

  test("shows aliases, defaults and environment variables compactly", () => {
    expect(helpFor([command.name, "instances"], person(80))).toContain("  list, ls ");
    expect(helpFor([command.name, "deploy"], person(120))).toContain("[default: .]");
    expect(helpFor([command.name, "share"], person(120))).toContain("[env: MINEKUBE_RELAY]");
  });
});

describe("an agent's help", () => {
  test("lists every command, subcommands too, and the environment", () => {
    const root = helpFor([command.name], agent);
    expect(root).toContain("instances list, ls");
    expect(root).toContain("ENVIRONMENT");
    expect(root).toContain("MINEKUBE_API_TOKEN");
    expect(root).not.toContain("--wizard");
  });

  test("keeps paragraphs on one line each and names the docs and global flags", () => {
    const dev = helpFor([command.name, "dev"], agent);
    expect(dev).toContain("Docs: https://minekube.com/cli/#mk-dev");
    expect(dev).toContain("GLOBAL FLAGS");
    const [first] = String.split(dev, "\n");
    expect((first ?? "").length).toBeGreaterThan(100);
  });

  test("has no wizard among its built-in flags", () => {
    expect(builtInFlags("agent").length).toBe(builtInFlags("human").length - 1);
  });
});
