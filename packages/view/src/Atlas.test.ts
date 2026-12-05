import { describe, expect, test } from "bun:test";
import * as Atlas from "./Atlas.ts";
import * as Sprite from "./Sprite.ts";
import { present } from "../test/present.ts";

const solid = (id: string, width: number, height: number, color: number) =>
  Sprite.contents(id, { width, height, pixels: new Uint32Array(width * height).fill(color) }, undefined);

describe("Atlas", () => {
  test("places every sprite on 16-texel boundaries without overlap, with the missing sprite", () => {
    const sprites = [solid("a", 16, 16, 0xffff0000), solid("b", 32, 32, 0xff00ff00), ...Array.from({ length: 40 }, (_, i) => solid(`c${i}`, 16, 16, 0xff0000ff))];
    const atlas = Atlas.stitch(sprites);
    expect(atlas.regions.size).toBe(43);
    const boxes = [...atlas.regions.values()];
    for (const box of boxes) {
      expect(box.x % 16).toBe(0);
      expect(box.y % 16).toBe(0);
      expect(box.x + box.width).toBeLessThanOrEqual(atlas.width);
      expect(box.y + box.height).toBeLessThanOrEqual(atlas.height);
    }
    for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
      expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    }
  });

  test("writes each sprite's pixels into its region, at every mip level", () => {
    const atlas = Atlas.stitch([solid("red", 16, 16, 0xffff0000)]);
    const region = present(atlas.regions.get("red"), "red");
    expect(atlas.levels).toHaveLength(5);
    for (const [level, pixels] of atlas.levels.entries()) {
      const stride = atlas.width >> level;
      const at = ((region.y >> level) * stride + (region.x >> level)) * 4;
      expect([...pixels.subarray(at, at + 4)]).toEqual([255, 0, 0, 255]);
    }
  });

  test("shows the first frame of an animation", () => {
    const strip = Sprite.contents("lava", { width: 16, height: 32, pixels: Uint32Array.from({ length: 512 }, (_, i) => (i < 256 ? 0xff000001 : 0xff000002)) }, { animation: { frames: [1, 0] } });
    const atlas = Atlas.stitch([strip]);
    const region = present(atlas.regions.get("lava"), "lava");
    expect(region.height).toBe(16);
    expect(atlas.levels[0][(region.y * atlas.width + region.x) * 4 + 2]).toBe(2);
  });
});
