import { describe, expect, test } from "bun:test";
import { Array } from "effect";
import * as Playback from "./Playback.ts";
import * as Renderer from "./Renderer.ts";
import * as World from "./World.ts";
import { present } from "../test/present.ts";

const view = (time: number, x: number, yaw = 0) =>
  World.View.make({ time, position: [x, 64, 0], yaw, pitch: 0, projection: Array.replicate(1, 16), viewRotation: Renderer.rotation(yaw, 0) });

describe("Playback", () => {
  test("moves evenly between views that arrive in bursts", () => {
    const playback = Playback.make();
    // The client's clock runs 1000 ms ahead of the browser's. Views arrive two at a time: the even
    // tick 80 ms after it was taken, the odd one with it 30 ms after.
    for (let tick = 0; tick < 10; tick++) playback.push(view(1000 + tick * 50, tick), (tick - (tick % 2)) * 50 + 80);
    // Playback runs 120 ms behind the fastest trip: browser time 500 shows the client at 1350, tick 7.
    expect(present(playback.at(500), "the view").position[0]).toBeCloseTo(7, 6);
    expect(present(playback.at(525), "the view").position[0]).toBeCloseTo(7.5, 6);
    expect(present(playback.at(10_000), "the view").position[0]).toBe(9);
  });

  test("turns between yaws like the client's rotation", () => {
    const playback = Playback.make();
    playback.push(view(0, 0, 10), 0);
    playback.push(view(50, 0, 30), 50);
    const between = present(playback.at(25 + 120), "the view").viewRotation;
    Array.forEach(Renderer.rotation(20, 0), (value, index) => expect(between[index]).toBeCloseTo(value, 6));
  });

  test("starts moving one tick before the view after a pause", () => {
    const playback = Playback.make();
    playback.push(view(0, 0), 0);
    playback.push(view(5000, 1), 5000);
    expect(present(playback.at(4900 + 120), "the view").position[0]).toBe(0);
    expect(present(playback.at(4950 + 120), "the view").position[0]).toBeCloseTo(0.5, 6);
  });
});
