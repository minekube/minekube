/** `value`, failing the test when it is missing. */
export const present = <A>(value: A | undefined, what: string): A => {
  if (value === undefined) throw new Error(`${what} is missing`);
  return value;
};
