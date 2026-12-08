/**
 * Text measured as a terminal shows it: rows of styled spans cut, padded and wrapped to an exact number of columns,
 * so every row of the view is as wide as its pane and nothing wraps or spills where the layout did not plan it.
 */
import { Array, Function, Option, String } from "effect";

/** The colors of the view, by what they mean. */
export type Tone = "text" | "dim" | "accent" | "good" | "warn" | "bad" | "info" | "bar" | "key";

export interface Span {
  readonly text: string;
  readonly tone?: Tone;
  readonly bold?: boolean;
  readonly underline?: boolean;
  /** Drawn on the bar's background, as the header and the chosen rows of a list are. */
  readonly bar?: boolean;
}

export type Row = ReadonlyArray<Span>;

/** A span of `text` in `tone`. */
export const tone = (shade: Tone) => (text: string): Span => ({ text, tone: shade });

/** A span of plain text. */
export const plainSpan = (text: string): Span => ({ text });

/** How many columns `text` takes in a terminal. */
export const width = (text: string) => Bun.stringWidth(text);

/** The row's text, unstyled. */
export const plain = (row: Row) => Array.join(Array.map(row, (part) => part.text), "");

/** `count` spaces. */
export const spaces = (count: number) => String.repeat(" ", Math.max(0, count));

/** The longest start of `text` that fits `columns`. */
const fitting = (text: string, columns: number) => {
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = width(char);
    if (used + size > columns) break;
    out += char;
    used += size;
  }
  return out;
};

/** `text` in at most `columns` columns, ending in `…` where it was cut. */
export const cut: {
  (columns: number): (text: string) => string;
  (text: string, columns: number): string;
} = Function.dual(2, (text: string, columns: number): string => {
  if (columns <= 0) return "";
  if (width(text) <= columns) return text;
  return `${fitting(text, columns - 1)}…`;
});

/** `text` cut or padded with spaces to exactly `columns` columns. */
export const pad: {
  (columns: number): (text: string) => string;
  (text: string, columns: number): string;
} = Function.dual(2, (text: string, columns: number): string => {
  const shown = cut(text, columns);
  return `${shown}${spaces(columns - width(shown))}`;
});

/** The row in exactly `columns` columns: cut where it is longer, padded with plain spaces where it is shorter. */
export const fit: {
  (columns: number): (row: Row) => Row;
  (row: Row, columns: number): Row;
} = Function.dual(2, (row: Row, columns: number): Row => {
  const out: Array<Span> = [];
  let used = 0;
  for (const part of row) {
    const room = columns - used;
    if (room <= 0) break;
    const text = cut(part.text, room);
    if (text !== "") out.push({ ...part, text });
    used += width(text);
  }
  if (used < columns) out.push({ text: spaces(columns - used) });
  return out;
});

/** The row in exactly `columns` columns, as `fit`, its padding on the bar's background. */
export const fitBar: {
  (columns: number): (row: Row) => Row;
  (row: Row, columns: number): Row;
} = Function.dual(2, (row: Row, columns: number): Row => {
  const fitted = fit(row, columns);
  const last = fitted[fitted.length - 1];
  return last === undefined || last.tone !== undefined || String.trim(last.text) !== "" ? fitted : [...fitted.slice(0, -1), { text: last.text, tone: "bar", bar: true }];
});

/**
 * The first piece of `text` that fits `columns`, broken after its last space where the word it cuts fits a row of
 * its own (`fresh` columns wide); a word longer than that, as a path or a URL, fills the row and goes on in the next.
 */
const piece = (text: string, columns: number, fresh: number = columns): string => {
  const out = fitting(text, columns);
  if (out.length === text.length) return out;
  if (out === "") return String.slice(0, 1)(text);
  return Option.match(String.lastIndexOf(" ")(out), {
    onNone: () => out,
    onSome: (space) => {
      const cut = String.slice(space + 1)(text);
      const word = Option.match(String.indexOf(" ")(cut), { onNone: () => cut, onSome: (end) => String.slice(0, end)(cut) });
      return space > 0 && width(word) <= fresh ? String.slice(0, space + 1)(out) : out;
    },
  });
};

/** `text` wrapped to `columns`, at spaces where it can be, each piece at most `columns` wide. */
export const wrap: {
  (columns: number): (text: string) => ReadonlyArray<string>;
  (text: string, columns: number): ReadonlyArray<string>;
} = Function.dual(2, (text: string, columns: number): ReadonlyArray<string> => {
  if (columns <= 0) return [];
  const pieces: Array<string> = [];
  let rest = text;
  while (width(rest) > columns) {
    const next = piece(rest, columns);
    pieces.push(String.trimEnd(next));
    rest = String.slice(next.length)(rest);
  }
  pieces.push(rest);
  return pieces;
});

/** Spans wrapped to `columns`, their styles kept, each row after the first indented by `indent` columns. */
export const wrapSpans: {
  (options: { readonly columns: number; readonly indent: number }): (row: Row) => ReadonlyArray<Row>;
  (row: Row, options: { readonly columns: number; readonly indent: number }): ReadonlyArray<Row>;
} = Function.dual(2, (row: Row, { columns, indent }: { readonly columns: number; readonly indent: number }): ReadonlyArray<Row> => {
  const rows: Array<Array<Span>> = [[]];
  let used = 0;
  const newRow = () => {
    rows.push(indent > 0 ? [{ text: spaces(indent) }] : []);
    used = indent;
  };
  for (const part of row) {
    let rest = part.text;
    while (rest !== "") {
      const room = columns - used;
      if (room <= 0) {
        newRow();
        rest = String.trimStart(rest);
        continue;
      }
      if (width(rest) <= room) {
        rows[rows.length - 1]?.push({ ...part, text: rest });
        used += width(rest);
        break;
      }
      // At a space of this span where there is one; a word that would start the row anew moves there whole.
      const head = piece(rest, room, columns - indent);
      const atSpace = head.length < rest.length && String.endsWith(" ")(head);
      const moves = !atSpace && used > indent && room < 12;
      if (!moves) rows[rows.length - 1]?.push({ ...part, text: String.trimEnd(head) });
      rest = moves ? rest : String.slice(head.length)(rest);
      newRow();
      rest = String.trimStart(rest);
    }
  }
  return rows;
});
