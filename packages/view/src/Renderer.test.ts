import { describe, expect, test } from "bun:test";
import * as Renderer from "./Renderer.ts";

describe("Renderer", () => {
  test("draws the sections in front of the eye, not those behind or far to the side", () => {
    // Yaw 0 looks toward +z.
    const view = Renderer.cameraView({ x: 0.5, y: 70, z: 0.5, yaw: 0, pitch: 0 }, 16 / 9);
    const inView = Renderer.frustum(view);
    expect(inView([0, 64, 32], view.position)).toBe(true);
    expect(inView([0, 64, -48], view.position)).toBe(false);
    expect(inView([-160, 64, 16], view.position)).toBe(false);
    // The eye's own section, and the one behind it whose box reaches past the eye.
    expect(inView([0, 64, 0], view.position)).toBe(true);
    expect(inView([0, 64, -16], view.position)).toBe(true);
  });
});
