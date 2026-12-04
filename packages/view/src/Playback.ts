import * as Renderer from "./Renderer.ts";
import type * as World from "./World.ts";

/**
 * Plays a client's views back smoothly. The client samples its eye about once a tick and stamps
 * each view with its own clock; views reach the browser in bursts, late by however long the trip
 * took. Playback runs a little behind the client's clock and interpolates between the two views
 * around that moment, as the client itself does between ticks.
 */
export interface Playback {
  readonly push: (view: World.View, arrived: number) => void;
  /** The view to draw at browser time `now`, or undefined before the first view. */
  readonly at: (now: number) => Renderer.View | undefined;
  /** Forget every view: the client entered another world. */
  readonly clear: () => void;
}

/** How far behind the client playback runs, in milliseconds: covers the jitter of the way here. */
const delay = 120;
/** Views further apart than this are a pause (the eye stood still), not one motion. */
const tick = 100;
/** Views kept, in milliseconds of the client's clock. */
const kept = 2000;

const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

export const make = (): Playback => {
  let views: Array<World.View> = [];
  /** Browser time minus client time of the fastest recent view: the clocks' offset plus the shortest trip. */
  let shift: number | undefined;
  let shifts: Array<readonly [time: number, shift: number]> = [];

  const push = (view: World.View, arrived: number) => {
    const last = views.at(-1);
    if (last !== undefined && view.time < last.time) views = [];
    views.push(view);
    while (views.length > 2 && views[1]!.time < view.time - kept) views.shift();
    shifts.push([view.time, arrived - view.time]);
    shifts = shifts.filter(([time]) => time >= view.time - kept);
    shift = Math.min(...shifts.map(([, shift]) => shift));
  };

  const at = (now: number): Renderer.View | undefined => {
    const last = views.at(-1);
    if (last === undefined || shift === undefined) return undefined;
    const time = now - shift - delay;
    const after = views.findIndex((view) => view.time > time);
    if (after === -1) return show(last);
    if (after === 0) return show(views[0]!);
    const from = views[after - 1]!, to = views[after]!;
    // After a pause the eye starts moving one tick before the next view, not when the pause began.
    const start = Math.max(from.time, to.time - tick);
    const t = time <= start ? 0 : (time - start) / (to.time - start);
    return {
      position: [lerp(from.position[0], to.position[0], t), lerp(from.position[1], to.position[1], t), lerp(from.position[2], to.position[2], t)],
      viewRotation: Renderer.rotation(lerp(from.yaw, to.yaw, t), lerp(from.pitch, to.pitch, t)),
      projection: to.projection,
    };
  };

  const clear = () => {
    views = [];
  };

  return { push, at, clear };
};

const show = (view: World.View): Renderer.View => ({ position: view.position, viewRotation: view.viewRotation, projection: view.projection });
