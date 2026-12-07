/**
 * Who gets what of `mk dev`: a person at a terminal the lines with a bar of keys (or the full-screen view with `--tui`); a
 * coding agent, a pipe or `--plain` the same lines without them. Who is an agent is `output.ts`'s to say (`Output`).
 */
import { Effect, Stdio } from "effect";
import { type Audience, Output } from "./output.ts";

/** How `mk dev` shows its session, and why. */
export interface Presentation {
  /** Keys and redraws: the lines with their bar, or the full-screen view. */
  readonly keys: boolean;
  readonly because: string;
}

/**
 * `--plain` wins; without a terminal on standard input and output there are no keys, `--tui` or not; `--tui` asks for
 * the full-screen view even where a coding agent runs `mk`; otherwise a person gets keys and an agent does not.
 */
export const present = (options: { readonly tui: boolean; readonly plain: boolean; readonly terminal: boolean; readonly audience: Audience }): Presentation => {
  if (options.plain) return { keys: false, because: "--plain" };
  if (!options.terminal) return { keys: false, because: options.tui ? "--tui needs a terminal on standard input and output" : "no terminal" };
  if (options.tui) return { keys: true, because: "--tui" };
  return options.audience === "agent" ? { keys: false, because: "a coding agent runs mk" } : { keys: true, because: "a person at a terminal" };
};

/** `present` for this run of `mk`. */
export const presentation = (options: { readonly tui: boolean; readonly plain: boolean }) =>
  Effect.gen(function* () {
    const output = yield* Output;
    const stdio = yield* Stdio.Stdio;
    const stdout = yield* stdio.stdoutIsTerminal;
    const stdin = yield* stdio.stdinIsTerminal;
    return present({ ...options, terminal: stdout && stdin, audience: output.audience });
  });
