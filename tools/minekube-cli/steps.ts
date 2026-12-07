/**
 * Long work as steps, for every command: at a person's terminal a spinner on the step at work, redrawn in place, then
 * one line with a check mark; a step inside another only names itself on the spinner. Off a terminal, for an agent or
 * a pipe, a line when each step starts and one when it ends, with its size and how long it took, never redrawn.
 */
import { Array, Clock, Console, Context, Effect, Exit, Fiber, Option, Ref, Schedule, Terminal } from "effect";
import { Output, styles } from "./output.ts";

/** The titles of the steps at work, innermost last, while a spinner shows them. */
const Active = Context.Reference<Option.Option<Ref.Ref<ReadonlyArray<string>>>>("@minekube/cli/steps/Active", { defaultValue: () => Option.none() });

/**
 * Whether the lines of steps go to stderr: for a command whose stdout is JSON (`--json`), so a script reads only the
 * JSON there.
 */
export const StepsToStderr = Context.Reference<boolean>("@minekube/cli/steps/StepsToStderr", { defaultValue: () => false });

/** Writes a step's line where steps go. */
const say = (line: string) => Effect.flatMap(StepsToStderr, (stderr) => (stderr ? Console.error(line) : Console.log(line)));

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** A duration as a person reads it: tenths below a minute, then minutes and seconds. */
export const took = (millis: number) =>
  millis < 60_000 ? `${(millis / 1000).toFixed(1)} s` : `${Math.floor(millis / 60_000)} min ${Math.round((millis % 60_000) / 1000)} s`;

/** What a finished step says after its title: its detail and, past a second, how long it took. */
export const finished = (given: { readonly detail: Option.Option<string>; readonly millis: number }) => {
  const parts = [...Option.toArray(given.detail), ...(given.millis >= 1000 ? [took(given.millis)] : [])];
  return parts.length === 0 ? "" : ` (${Array.join(parts, ", ")})`;
};

/** A step that is done already, as its line. */
export const done = Effect.fn("done")(function* (given: { readonly title: string; readonly detail?: string }) {
  const style = styles((yield* Output).color);
  yield* say(`${style.green("✓")} ${given.title}${given.detail === undefined ? "" : style.dim(` (${given.detail})`)}`);
});

/**
 * Runs `effect` as the step `title`. `detail` names what it did once it succeeded, such as a size; a failure leaves
 * its line marked and the error to the command.
 */
export const step = <A>(options: { readonly title: string; readonly detail?: (a: A) => string | undefined }) =>
<E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const { title } = options;
    const output = yield* Output;
    const style = styles(output.color);
    const started = yield* Clock.currentTimeMillis;
    const detailOf = (exit: Exit.Exit<A, E>) =>
      Exit.isSuccess(exit) && options.detail !== undefined ? Option.fromUndefinedOr(options.detail(exit.value)) : Option.none<string>();
    const line = (exit: Exit.Exit<A, E>, now: number) =>
      Exit.isSuccess(exit)
        ? `${style.green("✓")} ${title}${style.dim(finished({ detail: detailOf(exit), millis: now - started }))}`
        : `${style.red("✗")} ${title}`;
    const terminal = yield* Effect.serviceOption(Terminal.Terminal);
    if (!output.interactive || Option.isNone(terminal)) {
      yield* say(`${title}...`);
      const exit = yield* Effect.exit(effect);
      const now = yield* Clock.currentTimeMillis;
      yield* say(line(exit, now));
      return yield* exit;
    }
    const display = terminal.value.display;
    const active = yield* Active;
    if (Option.isSome(active)) {
      // Inside another step: on its spinner while it runs, no line of its own.
      yield* Ref.update(active.value, (titles) => [...titles, title]);
      return yield* effect.pipe(Effect.ensuring(Ref.update(active.value, (titles) => titles.slice(0, -1))));
    }
    const titles = yield* Ref.make<ReadonlyArray<string>>([title]);
    const frame = yield* Ref.make(0);
    const spinner = yield* Effect.forkDetach(
      Effect.gen(function* () {
        const index = yield* Ref.getAndUpdate(frame, (n) => (n + 1) % frames.length);
        const shown = yield* Ref.get(titles);
        yield* Effect.ignore(display(`\r\u001b[2K${style.cyan(frames[index] ?? "")} ${shown[shown.length - 1] ?? title}`));
      }).pipe(Effect.repeat(Schedule.spaced("80 millis"))),
    );
    const exit = yield* Effect.exit(effect.pipe(Effect.provideService(Active, Option.some(titles))));
    yield* Fiber.interrupt(spinner);
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.ignore(display(`\r\u001b[2K${line(exit, now)}\n`));
    return yield* exit;
  });
