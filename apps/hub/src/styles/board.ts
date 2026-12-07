import { Array, String } from "effect";
import type * as Board from "../kit/Board.ts";
import type * as Minecraft from "../scene/Minecraft.ts";
import type { Placement } from "./brand.ts";

// The departure board's look: black, amber letters in a monospace font, the heading rows dimmer, padded all round,
// lit by itself so it reads in any light.

/** The amber of the flaps, and the dimmer amber of the headings. */
export const amber = { bright: "#ffb21c", dim: "#b5771a" } as const;

/** How many rows at the top are headings. */
const headings = 2;

/**
 * Draws the rows a `Board` gives at `at`, `scale` times the size of chat text. The board's black reaches a character
 * and a row beyond its text on every side.
 */
export const departureBoard = <Msg, P extends Minecraft.Platform>(
  h: Minecraft.H<Msg, P>,
  parts: Board.Parts,
  options: { readonly at: Placement; readonly scale: number },
) => {
  const { at } = options;
  const width = Math.max(0, ...Array.map(parts.rows, (row) => row.length));
  const blank = String.repeat(width + 2)(" ");
  const padded = [blank, ...Array.map(parts.rows, (row) => ` ${row} `), blank];
  return h.textDisplay.at(at.x, at.y, at.z).facing(at.yaw).scale(options.scale).background(0xff0b0b0b).lineWidth(2000).brightness(15, 15)
    .children(...Array.flatMap(padded, (row, index) => [
      ...(index === 0 ? [] : ["\n"]),
      h.span.font("minecraft:uniform").color(index <= headings ? amber.dim : amber.bright).children(row),
    ]));
};
