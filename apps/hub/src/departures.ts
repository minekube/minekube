import { DateTime, String } from "effect";
import { line } from "./kit/Board.ts";

// What the hub's departure board says, with no server in sight: the station's name and time, its platforms, and who
// arrived last. The board (`kit/Board.ts`) turns its flaps to these rows; a style draws it.

/** Characters per row. */
export const width = 32;

/** The board's rows: a heading, the platforms, and who arrived last. */
export const rows = (options: { readonly time: string; readonly arrived: string | undefined }): ReadonlyArray<string> => [
  line(width, "MINEKUBE CENTRAL", options.time),
  line(width, "PLATFORM  DESTINATION", "STATUS"),
  line(width, "   0      EXPLORER", "BOARDING"),
  line(width, "   1      CREATOR", "BOARDING"),
  line(width, options.arrived === undefined ? "" : `ARRIVED   ${String.toUpperCase(options.arrived)}`, ""),
];

/** The time on the board: hours and minutes in UTC, the hub's one clock for everyone. */
export const clock = (millis: number) => {
  const now = DateTime.makeUnsafe(millis);
  const two = (part: number) => String.padStart(`${part}`, 2, "0");
  return `${two(DateTime.getPartUtc(now, "hour"))}:${two(DateTime.getPartUtc(now, "minute"))} UTC`;
};
