import { describe, expect, test } from "bun:test";
import * as Board from "./Board.ts";

describe("Board", () => {
  test("turns each flap forward through the flaps until it shows its new character", () => {
    const state = Board.start(["AB"]);
    expect(Board.rows(state)).toEqual(["  "]);
    expect(Board.rows({ ...state, step: 1 })).toEqual(["AA"]);
    expect(Board.rows({ ...state, step: 2 })).toEqual(["AB"]);
    expect(Board.turning({ ...state, step: 2 })).toBe(false);
  });

  test("turns from what it shows now when it gets new rows, and stays put for the rows it already turns to", () => {
    const half = Board.step(Board.start(["C"]));
    const retargeted = Board.retarget(half, ["B"]);
    expect(retargeted).toEqual({ from: ["A"], to: ["B"], step: 0 });
    expect(Board.retarget(retargeted, ["B"])).toBe(retargeted);
  });

  test("shows a character its flaps lack at once", () => {
    expect(Board.rows({ from: ["A"], to: ["é"], step: 1 })).toEqual(["é"]);
  });

  test("hands its view the rows as wide as the widest", () => {
    expect(Board.Board({ state: { from: [], to: ["AB", "C"], step: 9 }, view: (parts) => parts.rows })).toEqual(["AB", "C "]);
  });

  test("lays out a row: left cut to leave a space before right", () => {
    expect(Board.line(10, "PLATFORM", "OK")).toBe("PLATFOR OK");
    expect(Board.line(10, "A", "OK")).toBe("A       OK");
  });
});
