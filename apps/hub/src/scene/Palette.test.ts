import { describe, expect, test } from "bun:test";
import { nearest, quantize, rgbOf } from "./Palette.ts";

describe("map colors", () => {
  test("leaves what is mostly transparent transparent", () => {
    expect(nearest(0x00ff9800)).toBe(0);
    expect(nearest(0x7fff9800)).toBe(0);
  });

  test("picks a color a map has exactly when there is one", () => {
    // Snow at its brightest shade: base 8, shade 2.
    expect(nearest(0xffffffff)).toBe(8 * 4 + 2);
    expect(rgbOf(8 * 4 + 2)).toBe(0xffffff);
  });

  test("brings Minekube orange close", () => {
    const rgb = rgbOf(nearest(0xffff9800));
    const [r, g, b] = [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff];
    expect(r).toBeGreaterThan(200);
    expect(g).toBeGreaterThan(110);
    expect(g).toBeLessThan(190);
    expect(b).toBeLessThan(80);
  });

  test("turns pixels into map pixels, row by row", () => {
    expect(Array.from(quantize([0, 0xffffffff, 0xffffffff]))).toEqual([0, 34, 34]);
  });
});
