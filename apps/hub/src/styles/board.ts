import { Array, String } from "effect";
import type * as Board from "../kit/Board.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import type { Placement } from "./brand.ts";

// The departure board's look: black, bold amber letters in a monospace font, the heading row dimmer, padded all round,
// lit by itself so it reads in any light and from afar.

/** The amber of the flaps, and the dimmer amber of the headings. */
export const amber = { bright: "#ffb21c", dim: "#b5771a" } as const;

/** How many rows at the top are headings. */
const headings = 1;

/**
 * Draws the rows a `Board` gives at `at`, `scale` times the size of chat text. The board's black reaches a character
 * and a row beyond its text on every side, unless `padded` is false: on a board whose black is built around it.
 */
export const departureBoard = <Msg, P extends Minecraft.Platform>(
  h: Minecraft.H<Msg, P>,
  parts: Board.Parts,
  options: { readonly at: Placement; readonly scale: number; readonly padded?: boolean },
) => {
  const { at } = options;
  const width = Math.max(0, ...Array.map(parts.rows, (row) => row.length));
  const blank = String.repeat(width + 2)(" ");
  const padded = options.padded === false ? parts.rows : [blank, ...Array.map(parts.rows, (row) => ` ${row} `), blank];
  // The headings are the first rows of the board's text, after the blank one when it is padded.
  const top = options.padded === false ? headings - 1 : headings;
  return h.textDisplay.at(at.x, at.y, at.z).facing(at.yaw).scale(options.scale).background(0xff0b0b0b).lineWidth(2000).brightness(15, 15)
    .children(...Array.flatMap(padded, (row, index) => [
      ...(index === 0 ? [] : ["\n"]),
      h.span.font("minecraft:uniform").bold().color(index <= top ? amber.dim : amber.bright).children(row),
    ]));
};
