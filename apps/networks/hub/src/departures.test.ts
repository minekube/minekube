import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import * as Departures from "./departures.ts";

// What the board says: every row as wide as the board, the name of who arrived as Mojang gave it, cut to the row.

describe("Departures", () => {
  test("names who arrived last in full, up to Minecraft's sixteen characters", () => {
    const rows = Departures.rows({ time: "16:12 UTC", arrived: "Notch_The_Second" });
    expect(rows).toEqual(["DEPARTURES     16:12 UTC", "0 EXPLORER      BOARDING", "1 CREATOR       BOARDING", "ARRIVED NOTCH_THE_SECOND"]);
    expect(Array.every(rows, (row) => row.length === Departures.width)).toBe(true);
  });

  test("cuts a longer name at the board's edge, ARRIVED kept", () => {
    const rows = Departures.rows({ time: "16:12 UTC", arrived: "a_name_much_longer_than_any_minecraft_allows" });
    expect(rows[3]).toBe("ARRIVED A_NAME_MUCH_LONG");
    expect(rows[3]?.length).toBe(Departures.width);
  });
});
