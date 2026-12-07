import { describe, expect, test } from "bun:test";
import { Effect, Record, Result, Schema, String } from "effect";
import * as LabelSelector from "../src/LabelSelector.ts";

const parse = (text: string) => Effect.runSync(LabelSelector.parse(text));
const failure = (text: string) => {
  const result = Effect.runSync(Effect.result(LabelSelector.parse(text)));
  if (Result.isSuccess(result)) throw new Error(`"${text}" parsed as ${LabelSelector.format(result.success)}`);
  return result.failure.message;
};
const selects = (text: string, labels: LabelSelector.Labels) => LabelSelector.matches(parse(text))(labels);

// The examples from https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/
describe("the Kubernetes examples", () => {
  const production = { environment: "production", tier: "frontend" };
  const qa = { environment: "qa", tier: "backend", partition: "customerA" };
  const dev = { environment: "dev", tier: "cache" };

  test("equality-based", () => {
    expect(selects("environment = production", production)).toBe(true);
    expect(selects("environment = production", qa)).toBe(false);
    expect(selects("environment == production", production)).toBe(true);
    expect(selects("tier != frontend", production)).toBe(false);
    expect(selects("tier != frontend", qa)).toBe(true);
    // `!=` also selects what has no such label.
    expect(selects("partition != customerA", dev)).toBe(true);
    expect(selects("environment=production,tier!=frontend", production)).toBe(false);
    expect(selects("environment=production,tier!=frontend", { environment: "production", tier: "backend" })).toBe(true);
  });

  test("set-based", () => {
    expect(selects("environment in (production, qa)", production)).toBe(true);
    expect(selects("environment in (production, qa)", qa)).toBe(true);
    expect(selects("environment in (production, qa)", dev)).toBe(false);
    expect(selects("tier notin (frontend, backend)", dev)).toBe(true);
    expect(selects("tier notin (frontend, backend)", production)).toBe(false);
    expect(selects("tier notin (frontend, backend)", {})).toBe(true);
    expect(selects("partition", qa)).toBe(true);
    expect(selects("partition", production)).toBe(false);
    expect(selects("!partition", production)).toBe(true);
    expect(selects("!partition", qa)).toBe(false);
    expect(selects("partition in (customerA, customerB),environment!=qa", qa)).toBe(false);
    expect(selects("partition in (customerA, customerB),environment!=qa", { ...qa, environment: "production" })).toBe(true);
    expect(selects("partition,environment notin (qa)", { ...qa, environment: "production" })).toBe(true);
  });

  test("an empty selector selects everything", () => {
    expect(parse("")).toEqual({});
    expect(selects("", {})).toBe(true);
    expect(selects("  ", production)).toBe(true);
  });
});

test("equalities become matchLabels, the rest matchExpressions", () => {
  expect(parse("stage=lobby,minekube.com/entry==true,game in (arena,duels),tier!=cache,draining,!old")).toEqual({
    matchLabels: { stage: "lobby", "minekube.com/entry": "true" },
    matchExpressions: [
      { key: "game", operator: "In", values: ["arena", "duels"] },
      { key: "tier", operator: "NotIn", values: ["cache"] },
      { key: "draining", operator: "Exists" },
      { key: "old", operator: "DoesNotExist" },
    ],
  });
});

test("format reads back to a selector that picks the same labels, and is the same text for the same selector", () => {
  for (const text of ["stage=lobby", "a=b,c in (d,e),!f", "x notin (1,2),y!=3,z", "minekube.com/entry=true", "empty="]) {
    expect(LabelSelector.format(parse(LabelSelector.format(parse(text))))).toBe(LabelSelector.format(parse(text)));
    expect(parse(LabelSelector.format(parse(text)))).toEqual(parse(text));
  }
  expect(LabelSelector.format(parse("a = b , c in ( d , e ) , ! f"))).toBe("a=b,c in (d,e),!f");
  // One text whatever the order: the API keys a network's deployments by it.
  expect(LabelSelector.format(parse("b=2,a=1"))).toBe("a=1,b=2");
  expect(LabelSelector.format(parse("z,!y,mode in (solo,duo),x notin (3,1)"))).toBe("mode in (duo,solo),x notin (1,3),!y,z");
  expect(LabelSelector.format(parse("!y,mode in (duo,solo),z,x notin (1,3)"))).toBe("mode in (duo,solo),x notin (1,3),!y,z");
});

test("invalid selectors are rejected with a reason", () => {
  expect(failure("=lobby")).toContain("expected a label key");
  expect(failure("stage=lobby,")).toContain("missing after the last");
  expect(failure("stage in (lobby")).toContain('expected "," or ")"');
  expect(failure("stage in lobby")).toContain('expected "("');
  expect(failure("stage lobby")).toContain('unexpected "lobby"');
  expect(failure("!stage=lobby")).toContain("takes no operator");
  expect(failure("stage=a,stage=b")).toContain("cannot equal two values");
  expect(failure("-stage=lobby")).toContain("not a valid label key");
  expect(failure("Bad_Prefix/stage")).toContain("invalid prefix");
  expect(failure(`stage=${String.repeat("x", 64)}`)).toContain("not a valid label value");
  expect(failure("stage=lob by")).toContain('expected ","');
});

test("keys that name what every object has are labels like any other", () => {
  for (const key of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
    expect(selects(key, {})).toBe(false);
    expect(selects(`!${key}`, {})).toBe(true);
    expect(selects(`${key}=a`, {})).toBe(false);
    expect(selects(`${key}=a`, { [key]: "a" })).toBe(true);
    expect(selects(`${key} notin (a)`, {})).toBe(true);
  }
  // A computed `__proto__` is an own key, as JSON.parse makes it, not the prototype.
  const own = () => ({ ["__proto__"]: "a" });
  expect(Record.has(own(), "__proto__")).toBe(true);
  const proto = LabelSelector.matches({ matchLabels: own() });
  expect(proto({})).toBe(false);
  expect(proto(own())).toBe(true);
});

test("the text form as a schema, as `?selector=…` carries it", () =>
  Effect.runPromise(Effect.gen(function* () {
    const decode = Schema.decodeUnknownEffect(LabelSelector.FromString);
    const decoded = yield* decode("stage=lobby,game in (a,b)");
    expect(decoded).toEqual(parse("stage=lobby,game in (a,b)"));
    const refused = yield* Effect.flip(decode("a in"));
    expect(refused.message).toContain('expected "(" after "in"');
    const encoded = yield* Schema.encodeEffect(LabelSelector.FromString)(parse("stage=lobby,!draining"));
    expect(encoded).toBe("stage=lobby,!draining");
  })));
