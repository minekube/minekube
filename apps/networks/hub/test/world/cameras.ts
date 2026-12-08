import { ground, spawn } from "../../src/Hall.ts";

// Where the hall is looked at from, in previews and in-game screenshots alike: the eye, Minecraft's yaw and pitch.

const eye = (x: number, y: number, z: number) => [x, y + 1.62, z] as const;

export const cameras = [
  { name: "arrival", eye: eye(spawn.x, spawn.y, spawn.z), yaw: 180, pitch: -8 },
  { name: "platform", eye: eye(15.5, ground + 1, -20.5), yaw: 150, pitch: -12 },
  { name: "track", eye: eye(8.5, ground + 2, -24.5), yaw: 180, pitch: 35 },
  { name: "end", eye: eye(0.5, ground + 1, -70.5), yaw: 180, pitch: -22 },
  { name: "back", eye: eye(0.5, ground + 1, -60.5), yaw: 0, pitch: -10 },
] as const;
