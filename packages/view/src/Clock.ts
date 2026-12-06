import { Array } from "effect";
import { dual } from "effect/Function";
/**
 * The client's clock as the browser follows it. The client stamps views and entities with its own
 * clock; they reach the browser in bursts, late by however long the trip took. The browser shows
 * the client's world a little behind its clock and interpolates between the two samples around
 * that moment, as the client itself does between ticks. Views and entities share one clock, so
 * the eye and what it looks at stay in step.
 */
export interface Clock {
  /** A sample stamped `time` by the client arrived at browser time `arrived`. */
  readonly note: (time: number, arrived: number) => void;
  /** The client time to show at browser time `now`, or undefined before the first sample. */
  readonly at: (now: number) => number | undefined;
}

/** How far behind the client the browser runs, in milliseconds: covers the jitter of the way here. */
export const delay = 120;
/** Samples further apart than this are a pause (nothing moved), not one motion. */
export const pause = 100;
/** Samples remembered, in milliseconds of the client's clock. */
export const kept = 2000;

export const make = (): Clock => {
  /** Browser time minus client time of the fastest recent sample: the clocks' offset plus the shortest trip. */
  let shift: number | undefined;
  let shifts: Array<readonly [time: number, shift: number]> = [];
  return {
    note: (time, arrived) => {
      shifts.push([time, arrived - time]);
      shifts = Array.filter(shifts, ([at]) => at >= time - kept);
      shift = Math.min(...Array.map(shifts, ([, value]) => value));
    },
    at: (now) => (shift === undefined ? undefined : now - shift - delay),
  };
};

/**
 * How far `time` is from the sample at `from` to the one at `to`, 0 to 1. After a pause, motion
 * starts `pause` before the later sample, not when the pause began.
 */
export const progress: {
  (to: number, time: number): (from: number) => number;
  (from: number, to: number, time: number): number;
} = dual(3, (from: number, to: number, time: number): number => {
  const start = Math.max(from, to - pause);
  return time <= start ? 0 : Math.min(1, (time - start) / (to - start));
});
