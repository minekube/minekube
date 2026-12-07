import { Array, Option, Schema, Stream, String } from "effect";
import { Subscription } from "effect/ui";

/**
 * A split-flap board, as on a station: rows of characters, each a flap that turns forward through `flaps`, one step
 * at a time, until it shows its new character, so a change ripples over the board.
 *
 * `Board` is headless. The consumer owns the state (`State`, in its model), starts it with `start`, points it at new
 * rows with `retarget`, turns it one step with `step` on each message the `flapping` subscription sends, and draws
 * what `Board` gives its `view`: the rows as the flaps show them now. Nothing here knows how a board looks or where
 * it stands; a style draws it with the scene's displays, or with blocks.
 */

/** The characters on a flap, in the order it turns through them. */
export const flaps: ReadonlyArray<string> = Array.fromIterable(" ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:.-_");

/** A board turning from the rows `from` to the rows `to`, `step` steps in. */
export const State = Schema.Struct({ from: Schema.Array(Schema.String), to: Schema.Array(Schema.String), step: Schema.Int });
export type State = typeof State.Type;

/** A board that shows nothing yet, turning to `rows`. */
export const start = (rows: ReadonlyArray<string>): State => ({ from: [], to: rows, step: 0 });

/** Where `character` is on a flap; a character it lacks has none, and is shown at once. */
const position = (character: string) => Array.findFirstIndex(flaps, (flap) => flap === character);

/** The steps a flap turns from `from` to `to`. */
const turns = (from: string, to: string) =>
  Option.match(Option.all([position(from), position(to)]), {
    onNone: () => (from === to ? 0 : 1),
    onSome: ([start, end]) => (end - start + flaps.length) % flaps.length,
  });

/** The longest row of `from` and `to`. */
const widthOf = (from: ReadonlyArray<string>, to: ReadonlyArray<string>) => Math.max(0, ...Array.map([...from, ...to], (row) => row.length));

/** Each row of `from` and `to` as pairs of characters, a flap's start and end, padded to the widest row. */
const pairs = (from: ReadonlyArray<string>, to: ReadonlyArray<string>) => {
  const width = widthOf(from, to);
  const characters = (rows: ReadonlyArray<string>, row: number) => Array.fromIterable(String.padEnd(rows[row] ?? "", width));
  return Array.map(Array.range(0, Math.max(from.length, to.length, 1) - 1), (row) => Array.zip(characters(from, row), characters(to, row)));
};

/** The steps the slowest flap turns from `from` to `to`: after these the board shows `to`. */
export const duration = (from: ReadonlyArray<string>, to: ReadonlyArray<string>) =>
  Array.reduce(Array.flatten(pairs(from, to)), 0, (most, [start, end]) => Math.max(most, turns(start, end)));

/** What the board shows `step` steps into turning from `from` to `to`. */
export const shown = (from: ReadonlyArray<string>, to: ReadonlyArray<string>, step: number): ReadonlyArray<string> =>
  Array.map(pairs(from, to), (row) =>
    Array.join(Array.map(row, ([start, end]) => {
      if (step >= turns(start, end)) return end;
      return Option.match(position(start), {
        onNone: () => start,
        onSome: (at) => flaps[(at + step) % flaps.length] ?? end,
      });
    }), ""));

/** What the board shows now. */
export const rows = (state: State): ReadonlyArray<string> => shown(state.from, state.to, state.step);

/** Whether the board's flaps are still turning. */
export const turning = (state: State): boolean => state.step < duration(state.from, state.to);

/** The board turning from what it shows now to `to`; the same state when it already turns to `to`. */
export const retarget = (state: State, to: ReadonlyArray<string>): State =>
  Array.makeEquivalence(String.Equivalence)(state.to, to) ? state : { from: rows(state), to, step: 0 };

/** The board one step on; the same state once it shows its rows. */
export const step = (state: State): State => (turning(state) ? { ...state, step: state.step + 1 } : state);

/** How long a flap takes to turn one step. */
export const pace = "60 millis";

/** Sends `message` at each step while the board turns, and nothing once it shows its rows. */
export const flapping = <Msg>(state: State, message: Msg) =>
  turning(state) && Subscription.make("board-flaps", Stream.tick(pace).pipe(Stream.as(message)));

/** `left` and `right` on one row `width` characters wide, `left` cut to leave a space before `right`. */
export const line = (width: number, left: string, right: string): string => {
  const start = String.slice(left, 0, Math.max(0, width - right.length - 1));
  return String.padEnd(start, width - right.length) + right;
};

/** What a `Board` gives its `view`. */
export interface Parts {
  /** The rows as the flaps show them now, all as wide as the widest. */
  readonly rows: ReadonlyArray<string>;
  /** Whether the flaps are still turning. */
  readonly turning: boolean;
}

/** A board: calls `view` with the rows its flaps show in `state`, and returns what it returns. */
export const Board = <A>(options: { readonly state: State; readonly view: (parts: Parts) => A }): A =>
  options.view({ rows: rows(options.state), turning: turning(options.state) });
