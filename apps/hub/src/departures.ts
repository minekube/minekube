import { DateTime, String } from "effect";
import { line } from "./kit/Board.ts";

// What the hub's departure board says, with no server in sight: the station's name and time, its platforms, and who
// arrived last. The board (`kit/Board.ts`) turns its flaps to these rows; a style draws it.

/** Characters per row: few, so each is large enough to read down the hall; a Minecraft name fits beside ARRIVED. */
export const width = 24;

/** The board's rows: a heading with the time, the platforms, and who arrived last. */
export const rows = (options: { readonly time: string; readonly arrived: string | undefined }): ReadonlyArray<string> => [
  line(width, "DEPARTURES", options.time),
  line(width, "0 EXPLORER", "BOARDING"),
  line(width, "1 CREATOR", "BOARDING"),
  // The name right after ARRIVED, cut at the board's edge: Minecraft's sixteen characters fit.
  String.padEnd(options.arrived === undefined ? "" : String.slice(`ARRIVED ${String.toUpperCase(options.arrived)}`, 0, width), width),
];

/** The time on the board: hours and minutes in UTC, the hub's one clock for everyone. */
export const clock = (millis: number) => {
  const now = DateTime.makeUnsafe(millis);
  const two = (part: number) => String.padStart(`${part}`, 2, "0");
  return `${two(DateTime.getPartUtc(now, "hour"))}:${two(DateTime.getPartUtc(now, "minute"))} UTC`;
};
