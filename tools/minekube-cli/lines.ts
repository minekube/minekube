/**
 * `mk dev` as plain lines, for a coding agent, a pipe or `--plain`: each event of the session as one line with its
 * source in front (`build`, `main`, `server`, `api`, …), errors and warnings on stderr, in color only where
 * `FORCE_COLOR` asks for it. A person at a terminal gets the full-screen view (`dev-tui/`) instead; what stopping
 * told stays on the screen it gives back, as these lines.
 */
import { Array, Effect, Option, String } from "effect";
import { describe, type DevEvent, type Filter, level, printable, source, shows } from "./dev-events.ts";

/** How wide the source column is. */
const sourceColumns = 7;

const sgr = (codes: string, text: string, color: boolean) => (color ? `\u001b[${codes}m${text}\u001b[0m` : text);

/** Colors for sources, by name; an instance gets one of `rotation` by its name. */
const sourceColors: { readonly [source: string]: string } = {
  build: "36",
  deploy: "35",
  dev: "1",
  server: "32",
  client: "34",
  daemon: "34",
  docs: "2",
  api: "90",
  relay: "90",
  host: "90",
};
const rotation = ["32", "33", "34", "35", "36"];

const colorOf = (name: string) => {
  const known = sourceColors[name];
  if (known !== undefined) return known;
  return rotation[Bun.hash.crc32(name) % rotation.length] ?? "32";
};

/** The source, cut or padded to its column. */
const column = (raw: string) => {
  const name = printable(raw);
  const cut = Bun.stringWidth(name) > sourceColumns ? `${String.slice(name, 0, sourceColumns - 1)}…` : name;
  return `${cut}${String.repeat(" ", sourceColumns - Bun.stringWidth(cut))}`;
};

/** The event as its line, `source │ text`, each of its lines so, or none for one that tells nothing on its own. */
export const lineOf = ({ event, color }: { readonly event: DevEvent; readonly color: boolean }): Option.Option<string> =>
  Option.map(describe(event), (text) => {
    const from = source(event);
    const severity = level(event);
    const prefix = `${sgr(colorOf(from), column(from), color)} ${sgr("2", "│", color)} `;
    const lines = String.split(String.trimEnd(text), /\r?\n/u);
    return Array.join(Array.map(lines, (line) => `${prefix}${severity === "error" ? sgr("31", line, color) : severity === "warn" ? sgr("33", line, color) : line}`), "\n");
  });

/** Prints each event `filter` shows as its line, for a pipe or a coding agent: no keys, and color only if asked. */
export const printEach = ({ filter, color }: { readonly filter: Filter; readonly color: boolean }) => (event: DevEvent) =>
  shows(filter)(event)
    ? Option.match(lineOf({ event, color }), {
      onNone: () => Effect.void,
      onSome: (line) => Effect.sync(() => void (level(event) === "info" ? process.stdout : process.stderr).write(`${line}\n`)),
    })
    : Effect.void;
