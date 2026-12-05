import { describe, expect, test } from "bun:test";
import * as Animation from "./Animation.ts";
import * as Sprite from "./Sprite.ts";
import * as World from "./World.ts";

/** A 16 by 16 sprite of three frames, as the atlas names it (no namespace). */
const sprite = (id: string, interpolate: boolean) =>
  Sprite.contents(id, { width: 16, height: 48, pixels: new Uint32Array(16 * 48) }, { animation: { frametime: 8, interpolate } });

describe("Animation", () => {
  test("finds the sprites the stream names with their namespace", () => {
    const animation = Animation.make();
    animation.apply(World.Animations.make({ tick: 0, sprites: [["minecraft:block/magma", 1, 4]] }));
    animation.apply(World.Animate.make({ tick: 0, time: 1000, rate: 0 }));
    expect(animation.at(sprite("block/magma", true), 1000)).toEqual({ frame: 1, next: 2, progress: 0.5 });
    expect(animation.at(sprite("block/unknown", true), 1000)).toBeUndefined();
  });

  test("goes on at the rate the stream measured, and stands still when it stopped", () => {
    const animation = Animation.make();
    animation.apply(World.Animations.make({ tick: 0, sprites: [["minecraft:block/sea_lantern", 0, 0]] }));
    animation.apply(World.Animate.make({ tick: 0, time: 1000, rate: 0.02 }));
    animation.apply(World.Animate.make({ tick: 20, time: 2000, rate: 0 }));
    const lantern = sprite("block/sea_lantern", false);
    // 10 ticks in, frame 1; then 20 ticks, frame 2, however long it stands.
    expect(animation.at(lantern, 1500)).toEqual({ frame: 1, next: 2, progress: 0 });
    expect(animation.at(lantern, 9000)).toEqual({ frame: 2, next: 0, progress: 0 });
  });
});
