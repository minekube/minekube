import { dual } from "effect/Function";

/** `value`, failing the test when it is missing. */
export const present: {
  (what: string): <A>(value: A | undefined) => A;
  <A>(value: A | undefined, what: string): A;
} = dual(2, <A>(value: A | undefined, what: string): A => {
  if (value === undefined) throw new Error(`${what} is missing`);
  return value;
});
