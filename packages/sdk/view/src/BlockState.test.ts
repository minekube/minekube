import { expect, test } from "bun:test";
import { Effect, Random } from "effect";
import * as BlockState from "./BlockState.ts";

// Java's `Mth.getSeed` and `java.util.Random`, written out with 64-bit BigInt as in the Java
// source: the reference the number-only versions must match.
const mask48 = 0xffffffffffffn;
const javaSeed = (x: number, y: number, z: number) => {
  let value = BigInt(Math.imul(x, 3129871)) ^ (BigInt(z) * 116129781n) ^ BigInt(y);
  value = BigInt.asIntN(64, value * value * 42317861n + value * 11n);
  return value >> 16n;
};
class JavaRandom {
  private state = 0n;
  constructor(seed: bigint) {
    this.state = (seed ^ 0x5deece66dn) & mask48;
  }
  next(bits: number) {
    this.state = (this.state * 25214903917n + 11n) & mask48;
    return Number(BigInt.asIntN(32, this.state >> BigInt(48 - bits)));
  }
  nextLong() {
    return BigInt.asIntN(64, (BigInt(this.next(32)) << 32n) + BigInt(this.next(32)));
  }
}

test("block position seeds and random draws match Java's", () =>
  Effect.runPromise(Effect.gen(function* () {
  let checked = 0;
  const coordinate = (range: number) => Effect.map(Random.next, (random) => Math.floor((random - 0.5) * range));
  for (let i = 0; i < 2000; i++) {
    const randomX = yield* coordinate(60_000_000), randomY = yield* coordinate(1024), randomZ = yield* coordinate(60_000_000);
    const [x, y, z] = i < 10 ? [i - 5, -64 + i, 30_000_000 - i] : [randomX, randomY, randomZ];
    const expected = javaSeed(x, y, z);
    expect(BlockState.seed(x, y, z)).toBe(Number(expected & mask48));
    const ours = new BlockState.Random(BlockState.seed(x, y, z)), theirs = new JavaRandom(expected);
    for (const bound of [1, 2, 3, 4, 7, 16, 100, 1 << 30]) {
      // `nextInt` on top of `next(31)`, as Java's: compare the draws themselves.
      const a = ours.nextInt(bound);
      let sample = theirs.next(31), modulo = sample % bound;
      if ((bound & (bound - 1)) === 0) modulo = Number((BigInt(bound) * BigInt(sample)) >> 31n);
      else while (sample - modulo + (bound - 1) > 0x7fffffff) { sample = theirs.next(31); modulo = sample % bound; }
      expect(a).toBe(modulo);
    }
    expect(ours.nextLong()).toBe(Number(theirs.nextLong() & mask48));
    checked++;
  }
  expect(checked).toBe(2000);
})));
