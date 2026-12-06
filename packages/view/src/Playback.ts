import { Array, Option } from "effect";
import * as Clock from "./Clock.ts";
import * as Renderer from "./Renderer.ts";
import type * as World from "./World.ts";

/**
 * Plays a client's views back smoothly on its `Clock`: the client samples its eye about once a
 * tick, and the browser interpolates position, yaw and pitch between the two views around the
 * moment it shows.
 */
export interface Playback {
  readonly push: (view: World.View, arrived: number) => void;
  /** The view to draw at browser time `now`, or undefined before the first view. */
  readonly at: (now: number) => Renderer.View | undefined;
  /** Forget every view: the client entered another world. */
  readonly clear: () => void;
}

const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

export const make = (clock: Clock.Clock = Clock.make()): Playback => {
  let views: Array<World.View> = [];

  const push = (view: World.View, arrived: number) => {
    const last = views.at(-1);
    if (last !== undefined && view.time < last.time) views = [];
    views.push(view);
    while (views.length > 2 && views[1].time < view.time - Clock.kept) views.shift();
    clock.note(view.time, arrived);
  };

  const at = (now: number): Renderer.View | undefined => {
    const last = views.at(-1);
    const time = clock.at(now);
    if (last === undefined || time === undefined) return undefined;
    const found = Array.findFirstIndex(views, (view) => view.time > time);
    if (Option.isNone(found)) return show(last);
    const after = found.value;
    if (after === 0) return show(views[0]);
    const from = views[after - 1], to = views[after];
    const t = Clock.progress(from.time, to.time, time);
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
