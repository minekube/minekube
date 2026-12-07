/**
 * Who gets what of `mk dev`: a person at a terminal the full-screen view (`dev-tui/`); a coding agent, a pipe or
 * `--plain` the session as plain lines. Who is an agent is `output.ts`'s to say (`Output`).
 */
import { Effect, Stdio } from "effect";
import { type Audience, Output } from "./output.ts";

/** How `mk dev` shows its session, and why. */
export interface Presentation {
  /** The full-screen view with its keys, or plain lines. */
  readonly view: "tui" | "plain";
  readonly because: string;
}

/** `--plain` wins; without a terminal on standard input and output, or for a coding agent, lines; else the view. */
export const present = (options: { readonly plain: boolean; readonly terminal: boolean; readonly audience: Audience }): Presentation => {
  if (options.plain) return { view: "plain", because: "--plain" };
  if (!options.terminal) return { view: "plain", because: "no terminal" };
  return options.audience === "agent" ? { view: "plain", because: "a coding agent runs mk" } : { view: "tui", because: "a person at a terminal" };
};

/** `present` for this run of `mk`. */
export const presentation = (options: { readonly plain: boolean }) =>
  Effect.gen(function* () {
    const output = yield* Output;
    const stdio = yield* Stdio.Stdio;
    const stdout = yield* stdio.stdoutIsTerminal;
    const stdin = yield* stdio.stdinIsTerminal;
    return present({ plain: options.plain, terminal: stdout && stdin, audience: output.audience });
  });
