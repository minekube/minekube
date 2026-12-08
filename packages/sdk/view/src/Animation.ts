import { Array, String } from "effect";
import type * as Sprite from "./Sprite.ts";
import type * as World from "./World.ts";

/**
 * The client's animated textures as the browser plays them. The client moves every animated sprite
 * one step per texture tick (`SpriteContents.AnimationState.tick`); the stream says where each
 * sprite was at some texture tick (`Animations`) and how the count goes on (`Animate`). A sprite's
 * frame at a client time follows from both and the frames of its `.mcmeta`.
 */
export interface Animation {
  readonly apply: (frame: World.Frame) => void;
  /** Where `sprite` is at client time `time`; undefined before the stream said, so its first frame shows. */
  readonly at: (sprite: Sprite.Contents, time: number) => Phase | undefined;
}

/** A frame of a sprite (an index into its frame images), and for interpolating sprites the next one and how far toward it. */
export interface Phase {
  readonly frame: number;
  readonly next: number;
  /** 0 to 1 in thousandths, as `drawToAtlas` passes it; 0 unless the sprite interpolates. */
  readonly progress: number;
}

/** Samples of the tick count kept, in milliseconds of the client's clock. */
const kept = 10_000;

/** A sprite's name without the default namespace: the stream names `minecraft:block/magma`, the atlas `block/magma`. */
const key = (name: string) => (String.startsWith(name, "minecraft:") ? String.slice(name, "minecraft:".length) : name);

export const make = (): Animation => {
  /** Ticks into its cycle of each sprite at texture tick `start`. */
  let positions = new Map<string, readonly [frame: number, subFrame: number]>();
  let start = 0;
  let samples: Array<World.Animate> = [];

  /** The texture tick count at client time `time`. */
  const tickAt = (time: number) => {
    let sample = samples[0];
    for (const candidate of samples) if (candidate.time <= time) sample = candidate;
    return sample === undefined ? undefined : Math.floor(sample.tick + Math.max(0, time - sample.time) * sample.rate);
  };

  return {
    apply: (frame) => {
      if (frame._tag === "Animations") {
        positions = new Map(Array.map(frame.sprites, ([name, at, subFrame]) => [key(name), [at, subFrame] as const]));
        start = frame.tick;
      } else if (frame._tag === "Animate") {
        samples.push(frame);
        samples = Array.filter(samples, (sample) => sample.time >= frame.time - kept || sample === frame);
      }
    },
    at: (sprite, time) => {
      const animation = sprite.animation, known = positions.get(key(sprite.id));
      const tick = tickAt(time);
      if (animation === undefined || known === undefined || tick === undefined) return undefined;
      const cycle = Array.reduce(animation.frames, 0, (sum, frame) => sum + frame.time);
      if (cycle <= 0) return undefined;
      const [frameThen, subFrameThen] = known;
      const then = Array.reduce(animation.frames.slice(0, frameThen), 0, (sum, frame) => sum + frame.time) + subFrameThen;
      let left = (((then + tick - start) % cycle) + cycle) % cycle;
      let index = 0;
      while (left >= animation.frames[index].time) left -= animation.frames[index++].time;
      const current = animation.frames[index];
      const following = animation.frames[(index + 1) % animation.frames.length];
      return {
        frame: current.index,
        next: following.index,
        progress: animation.interpolate ? Math.trunc((left / current.time) * 1000) / 1000 : 0,
      };
    },
  };
};
