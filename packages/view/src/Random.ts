/**
 * The client's `SingleThreadedRandomSource`: Java's linear congruential generator, with
 * `MarsagliaPolarGaussian` for Gaussians, so that what the client scatters with a fixed seed (stars,
 * rain and snow columns) lands in the same place here.
 */

const f = Math.fround;

export interface Random {
  readonly nextFloat: () => number;
  readonly nextDouble: () => number;
  readonly nextGaussian: () => number;
}

export const make = (seed: bigint): Random => {
  let state = (seed ^ 25214903917n) & 281474976710655n;
  const next = (bits: number) => {
    state = (state * 25214903917n + 11n) & 281474976710655n;
    return Number(BigInt.asIntN(32, state >> BigInt(48 - bits)));
  };
  // A long times a float is a float in Java.
  const nextDouble = () => {
    const upper = next(26), lower = next(27);
    return f(f(upper * 2 ** 27 + lower) * f(1.110223e-16));
  };
  let nextNextGaussian: number | undefined;
  return {
    nextFloat: () => f(next(24) * f(5.9604645e-8)),
    nextDouble,
    nextGaussian: () => {
      if (nextNextGaussian !== undefined) {
        const cached = nextNextGaussian;
        nextNextGaussian = undefined;
        return cached;
      }
      let x: number, y: number, radiusSquared: number;
      do {
        x = 2 * nextDouble() - 1;
        y = 2 * nextDouble() - 1;
        radiusSquared = x * x + y * y;
      } while (radiusSquared >= 1 || radiusSquared === 0);
      const multiplier = Math.sqrt((-2 * Math.log(radiusSquared)) / radiusSquared);
      nextNextGaussian = y * multiplier;
      return x * multiplier;
    },
  };
};
