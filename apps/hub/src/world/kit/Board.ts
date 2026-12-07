import { Array, type Duration, Option, Schedule, Stream, String } from "effect";
import { Subscription } from "effect/ui";

// A split-flap board, as in old stations: each cell turns through its flaps, one at a time, until it shows the letter
// asked for. Headless: the text shown is the consumer's (in its Model), `Board.flapping` gives the steps over time as
// a Subscription, and the consumer draws the cells (blocks, text displays) as the style wants:
//
//   subscriptions: (model) => [Board.flapping({ name: "departures", shown: model.shown, target: model.target, onStep: (shown) => Message.Flapped({ shown }) })],
//   view: (h, model) => Board.cells({ text: model.shown, columns: 24, rows: 3 }).map((cell) => letter(h, cell)),
//
// | Part    | What                                                     |
// | :------ | :------------------------------------------------------- |
// | `cells` | every cell: its row, column and the letter it shows now  |

/** The flaps of a cell, in the order they turn. */
export const flaps = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:.-/'";

const flapOf = (letter: string) => Option.getOrElse(String.indexOf(String.toUpperCase(letter))(flaps), () => 0);

/** `text` laid out in `rows` of `columns`, cut or padded with blanks; a newline starts the next row. */
export const layout = (text: string, columns: number, rows: number): ReadonlyArray<string> => {
  const lines = String.split(text, "\n");
  return Array.makeBy(rows, (row) => String.padEnd(String.slice(String.toUpperCase(lines[row] ?? ""), 0, columns), columns, " "));
};

/** One flap further in every cell that does not show its target yet. */
export const step = (shown: ReadonlyArray<string>, target: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.map(target, (line, row) => {
    const now = shown[row] ?? String.padEnd("", line.length, " ");
    let out = "";
    for (let column = 0; column < line.length; column++) {
      const have = now[column] ?? " ", want = line[column] ?? " ";
      out += have === want ? have : flaps[(flapOf(have) + 1) % flaps.length];
    }
    return out;
  });

/** Every step from `shown` to `target`, the target last; none when they are the same. */
export const steps = (shown: ReadonlyArray<string>, target: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
  const out: Array<ReadonlyArray<string>> = [];
  let now = shown;
  const same = Array.makeEquivalence(String.Equivalence);
  for (let guard = 0; guard <= flaps.length && !same(now, target); guard++) {
    now = step(now, target);
    out.push(now);
  }
  return out;
};

export interface Cell {
  readonly row: number;
  readonly column: number;
  readonly letter: string;
}

/** The cells of a board showing `text`. */
export const cells = (options: { readonly text: string; readonly columns: number; readonly rows: number }): ReadonlyArray<Cell> =>
  Array.flatMap(layout(options.text, options.columns, options.rows), (line, row) =>
    Array.makeBy(options.columns, (column) => ({ row, column, letter: line[column] ?? " " })));

/**
 * The steps from what the board shows to `target`, one every `every` (70 ms by default, a flap's fall): a
 * Subscription to return while `shown` is not `target`. A new target starts again from what shows then.
 */
export const flapping = <Msg>(options: {
  readonly name: string;
  readonly shown: string;
  readonly target: string;
  readonly columns: number;
  readonly rows: number;
  readonly every?: Duration.Input | undefined;
  readonly onStep: (shown: string) => Msg;
}): Subscription.Subscription<Msg> => {
  const from = layout(options.shown, options.columns, options.rows);
  const to = layout(options.target, options.columns, options.rows);
  return Subscription.make(
    `${options.name}:${options.target}`,
    Stream.fromIterable(steps(from, to)).pipe(
      Stream.schedule(Schedule.spaced(options.every ?? "70 millis")),
      Stream.map((lines) => options.onStep(Array.join(lines, "\n"))),
    ),
  );
};
