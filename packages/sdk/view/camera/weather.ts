import { Array, String } from "effect";
import * as World from "../src/World.ts";

// Rain and snow as the client extracted them for its last frame (`WeatherRenderState`): how strong,
// the radius, and the columns, sent when they change. How each column moves the browser works out
// from the game time and the column's position (`src/Weather.ts`), so moving rain costs nothing here.

/** 14 bytes a column, as `World.Weather` describes them. */
const size = 14;

/**
 * A `ColumnInstance` as its record `toString` writes it. The list is read as one string: one call
 * into the client for hundreds of columns, instead of seven for each.
 */
const column = /x=(-?\d+), z=(-?\d+), bottomY=(-?\d+), topY=(-?\d+), uOffset=[^,]*, vOffset=[^,]*, lightCoords=(-?\d+)/g;

export const make = () => {
  let last: { intensity: number; radius: number; columns: string } | undefined;
  /** The columns read last, where the camera was then, and how many ticks ago. */
  let read: { found: Array<Array<RegExpMatchArray>>; columns: string; where: string; age: number } | undefined;
  return {
    tick: (minecraft: $net.minecraft.client.Minecraft): World.Weather | undefined => {
      const level = minecraft.gameRenderer.gameRenderState().levelRenderState;
      const state = level.weatherRenderState;
      const intensity = state.intensity <= 0 ? 0 : Math.round(state.intensity * 255) / 255;
      // The columns follow the camera's block and the ground: read again when the camera moves to
      // another block, and every second for the ground.
      const eye = level.cameraRenderState.pos;
      const where = `${Math.floor(eye.x)} ${Math.floor(eye.y)} ${Math.floor(eye.z)} ${state.radius} ${intensity > 0}`;
      if (read === undefined || read.where !== where || read.age++ >= 20) {
        // oxlint-disable-next-line typescript/no-base-to-string -- a Java List's toString lists its records, which `column` reads.
        const listed = intensity > 0 ? [`${state.rainColumns.toString()}`, `${state.snowColumns.toString()}`] : ["", ""];
        const found = Array.map(listed, (text) => Array.fromIterable(String.matchAll(text, column)));
        // What the browser needs of the columns, without the offsets that move every frame.
        const joined = Array.map(found, (matches) => Array.join(Array.map(matches, (match) => Array.join(match.slice(1), " ")), ","));
        read = { found, columns: Array.join(joined, "|"), where, age: 0 };
      }
      const { found, columns } = read;
      const radius = intensity > 0 ? state.radius : 0;
      if (last !== undefined && last.intensity === intensity && last.radius === radius && last.columns === columns) return undefined;
      if (last === undefined && intensity === 0) {
        last = { intensity, radius, columns };
        return undefined;
      }
      const changed = last?.columns !== columns;
      last = { intensity, radius, columns };
      if (!changed) return World.Weather.make({ intensity, radius });
      const bytes = new Uint8Array((found[0].length + found[1].length) * size);
      const view = new DataView(bytes.buffer);
      let at = 0;
      Array.forEach(found, (matches, kind) => {
        for (const [, x, z, bottom, top, light] of matches) {
          const packed = Number(light);
          view.setInt32(at, Number(x), true);
          view.setInt32(at + 4, Number(z), true);
          view.setInt16(at + 8, Number(bottom), true);
          view.setInt16(at + 10, Number(top), true);
          view.setUint8(at + 12, ((packed >> 4) & 15) | (((packed >> 20) & 15) << 4));
          view.setUint8(at + 13, kind);
          at += size;
        }
      });
      return World.Weather.make({ intensity, radius, columns: bytes });
    },
  };
};
