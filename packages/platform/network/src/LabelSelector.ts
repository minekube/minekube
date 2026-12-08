/**
 * Kubernetes label selectors, for picking instances by their labels: `stage=lobby`, `game in (arena,duels)`,
 * `!draining`. The registry and `mk instances -l` use this one implementation.
 *
 * Same semantics as Kubernetes (https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/):
 * every requirement must hold; `!=` and `notin` also match instances without the key; an empty selector
 * matches everything.
 */
import { Array, Effect, Option, Order, Record, Schema, SchemaIssue, SchemaTransformation, String } from "effect";

export const Labels = Schema.Record(Schema.String, Schema.String).annotate({ identifier: "Labels" });
export type Labels = typeof Labels.Type;

export const Operator = Schema.Literals(["In", "NotIn", "Exists", "DoesNotExist"]).annotate({ identifier: "Operator" });
export type Operator = typeof Operator.Type;

export const Requirement = Schema.Struct({
  key: Schema.String,
  operator: Operator,
  values: Schema.optionalKey(Schema.Array(Schema.String)),
}).annotate({ identifier: "Requirement" });
export type Requirement = typeof Requirement.Type;

export const LabelSelector = Schema.Struct({
  matchLabels: Schema.optionalKey(Labels),
  matchExpressions: Schema.optionalKey(Schema.Array(Requirement)),
}).annotate({ identifier: "LabelSelector" });
export type LabelSelector = typeof LabelSelector.Type;

export class InvalidSelector extends Schema.TaggedError<InvalidSelector, { readonly brand: unique symbol }>()("InvalidSelector", { selector: Schema.String, message: Schema.String }) {}

// A name: up to 63 characters, alphanumeric at both ends, `-`, `_`, `.` between. Keys may have a DNS prefix.
const name = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const prefix = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

const keyProblem = (key: string): string | undefined => {
  const slash = String.indexOf(key, "/");
  const [head, tail] = Option.isNone(slash) ? [undefined, key] : [String.slice(key, 0, slash.value), String.slice(key, slash.value + 1)];
  if (head !== undefined && (head.length > 253 || !prefix.test(head))) return `"${key}" has an invalid prefix`;
  return name.test(tail) ? undefined : `"${key}" is not a valid label key`;
};
const valueProblem = (value: string): string | undefined =>
  value === "" || name.test(value) ? undefined : `"${value}" is not a valid label value`;

type Token = { readonly kind: "word" | "op" | "(" | ")" | "," | "!"; readonly text: string };

const tokenize = (input: string): Token[] | string => {
  const tokens: Token[] = [];
  let at = 0;
  while (at < input.length) {
    const char = input[at];
    if (/\s/.test(char)) at++;
    else if (String.startsWith(input, "==", at) || String.startsWith(input, "!=", at)) {
      tokens.push({ kind: "op", text: String.slice(input, at, at + 2) });
      at += 2;
    } else if (char === "=") {
      tokens.push({ kind: "op", text: "=" });
      at++;
    } else if (char === "(" || char === ")" || char === "," || char === "!") {
      tokens.push({ kind: char, text: char });
      at++;
    } else {
      const [word] = /^[^\s=!(),]+/.exec(String.slice(input, at)) ?? [char];
      tokens.push({ kind: "word", text: word });
      at += word.length;
    }
  }
  return tokens;
};

/**
 * Reads the text form: requirements separated by commas, each one of `key=value` (or `==`), `key!=value`,
 * `key in (a,b)`, `key notin (a,b)`, `key`, `!key`. Equalities become `matchLabels`, the rest
 * `matchExpressions`, as Kubernetes' `ParseToLabelSelector` does.
 */
export const parse = (input: string): Effect.Effect<LabelSelector, InvalidSelector> =>
  Effect.suspend(() => {
    const fail = (message: string) => Effect.fail(InvalidSelector.make({ selector: input, message }));
    const tokens = tokenize(input);
    if (typeof tokens === "string") return fail(tokens);
    const matchLabels: { [key: string]: string } = {};
    const matchExpressions: Requirement[] = [];
    let at = 0;
    const next = () => tokens[at++];
    const peek = () => tokens[at];
    while (at < tokens.length) {
      const negated = peek()?.kind === "!";
      if (negated) at++;
      const key = next();
      if (key?.kind !== "word") return fail(`expected a label key at requirement ${matchExpressions.length + Record.keys(matchLabels).length + 1}`);
      const problem = keyProblem(key.text);
      if (problem !== undefined) return fail(problem);
      const after = peek();
      if (negated) {
        if (after !== undefined && after.kind !== ",") return fail(`"!${key.text}" takes no operator`);
        matchExpressions.push({ key: key.text, operator: "DoesNotExist" });
      } else if (after === undefined || after.kind === ",") {
        matchExpressions.push({ key: key.text, operator: "Exists" });
      } else if (after.kind === "op") {
        at++;
        const value = peek()?.kind === "word" ? next().text : "";
        const invalid = valueProblem(value);
        if (invalid !== undefined) return fail(invalid);
        if (after.text === "!=") matchExpressions.push({ key: key.text, operator: "NotIn", values: [value] });
        else if (Record.has(matchLabels, key.text) && matchLabels[key.text] !== value) return fail(`"${key.text}" cannot equal two values`);
        else matchLabels[key.text] = value;
      } else if (after.kind === "word" && (after.text === "in" || after.text === "notin")) {
        at++;
        if (next()?.kind !== "(") return fail(`expected "(" after "${after.text}"`);
        const values: string[] = [];
        for (;;) {
          const value = peek()?.kind === "word" ? next().text : "";
          const invalid = valueProblem(value);
          if (invalid !== undefined) return fail(invalid);
          values.push(value);
          const separator = next();
          if (separator?.kind === ")") break;
          if (separator?.kind !== ",") return fail(`expected "," or ")" in the values of "${key.text}"`);
        }
        matchExpressions.push({ key: key.text, operator: after.text === "in" ? "In" : "NotIn", values });
      } else {
        return fail(`unexpected "${after.text}" after "${key.text}"`);
      }
      const end = next();
      if (end !== undefined && end.kind !== ",") return fail(`expected "," before "${end.text}"`);
      if (end !== undefined && at === tokens.length) return fail("a requirement is missing after the last \",\"");
    }
    return Effect.succeed({
      ...(Record.keys(matchLabels).length > 0 ? { matchLabels } : {}),
      ...(matchExpressions.length > 0 ? { matchExpressions } : {}),
    });
  });

/** Strings in the order of their UTF-16 code units, as JavaScript compares them: the same everywhere. */
const byText = Order.String;

/**
 * The text form of `selector`, which `parse` reads back to a selector that picks the same labels. Its parts are sorted
 * (keys, then each set's values), so selectors that differ only in order have one text: `b=2,a=1` and `a=1,b=2` are
 * `a=1,b=2`, which is how the API keys a network's deployments.
 */
export const format = (selector: LabelSelector): string =>
  Array.join([
    ...Array.map(Array.sort(Record.toEntries(selector.matchLabels ?? {}), Order.mapInput(byText, ([key]: readonly [string, string]) => key)), ([key, value]) => `${key}=${value}`),
    ...Array.map(Array.sort(selector.matchExpressions ?? [], Order.mapInput(byText, ({ key, operator }: Requirement) => `${key}\u0000${operator}`)), ({ key, operator, values = [] }) => {
      const sorted = Array.sort(values, byText);
      switch (operator) {
        case "In":
          return `${key} in (${Array.join(sorted, ",")})`;
        case "NotIn":
          return sorted.length === 1 ? `${key}!=${sorted[0]}` : `${key} notin (${Array.join(sorted, ",")})`;
        case "Exists":
          return key;
        case "DoesNotExist":
          return `!${key}`;
      }
    }),
  ], ",");

/** The value of label `key`: only the object's own keys, not `toString` and the rest every object has. */
const label = (labels: Labels, key: string): string | undefined => (Record.has(labels, key) ? labels[key] : undefined);

/** A selector in its text form, as `?selector=…` carries it: `parse` decodes it, `format` encodes it. */
export const FromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.toType(LabelSelector),
    SchemaTransformation.transformEffect({
      decode: (text) => Effect.mapError(parse(text), (error) => new SchemaIssue.InvalidValue({ message: error.message })),
      encode: (selector) => Effect.succeed(format(selector)),
    }),
  ),
).annotate({ identifier: "LabelSelectorText" });

/** Whether `labels` satisfy every requirement of `selector`. */
export const matches =
  (selector: LabelSelector) =>
  (labels: Labels): boolean =>
    Array.every(Record.toEntries(selector.matchLabels ?? {}), ([key, value]) => label(labels, key) === value) &&
    Array.every(selector.matchExpressions ?? [], ({ key, operator, values = [] }) => {
      const value = label(labels, key);
      switch (operator) {
        case "In":
          return value !== undefined && values.includes(value);
        case "NotIn":
          return value === undefined || !values.includes(value);
        case "Exists":
          return value !== undefined;
        case "DoesNotExist":
          return value === undefined;
      }
    });
