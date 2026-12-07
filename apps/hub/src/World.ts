import { Array } from "effect";
import * as Hall from "./Hall.ts";

// The hub's world, with no server in sight: the hall (`Hall.ts`, HALL.md) on a site of its own. The site is the hall's
// chunks and the ring around them, as clients draw a chunk only with its eight neighbors; everything in it is the
// hall's, air where the hall places nothing, so whatever an earlier design left in a world found again goes. The game
// loads the site's chunks before it shows the hall (`game.ts`), and only those: beyond is the void.

/** The y of the hall's floor: players stand one above. */
export const ground = Hall.ground;

/** Where players arrive: the south end of the nave, facing north to the board. */
export const spawn = Hall.spawn;

/** Below this height a player has fallen out of the hall, and is brought back to `spawn`. */
export const fallen = ground - 24;

/** The time of day the hub holds: golden hour, the sun low through the glass (HALL.md). */
export const time = 12_300;

/** The chunks of the site: the hall's and one around them. */
export const chunks: ReadonlyArray<readonly [number, number]> = (() => {
  const xs = Array.map(Hall.chunks, ([x]) => x);
  const zs = Array.map(Hall.chunks, ([, z]) => z);
  return Array.flatMap(
    Array.range(Math.min(...xs) - 1, Math.max(...xs) + 1),
    (x) => Array.map(Array.range(Math.min(...zs) - 1, Math.max(...zs) + 1), (z) => [x, z] as const),
  );
})();

/**
 * The site's volume, corners inclusive: all its chunks, from below the hall's foundations to above its vault. The
 * world's view fills it with air before it draws the hall.
 */
export const site = (() => {
  const xs = Array.map(chunks, ([x]) => x);
  const zs = Array.map(chunks, ([, z]) => z);
  return {
    from: { x: Math.min(...xs) * 16, y: ground - 8, z: Math.min(...zs) * 16 },
    to: { x: Math.max(...xs) * 16 + 15, y: ground + 40, z: Math.max(...zs) * 16 + 15 },
  } as const;
})();
