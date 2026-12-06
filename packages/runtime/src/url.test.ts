// The URL polyfill against the web-platform-tests (`test/wpt/url`, from WPT commit 7901dcf, under `test/wpt/LICENSE.md`):
// the parser's data (`urltestdata.json`), the setters' (`setters_tests.json`), domain to ASCII
// (`toascii.json`), and the testharness files for `URLSearchParams` and the statics, run as they are
// (`test/harness.ts`). The classes are imported, so Bun's native ones are not what is tested.
import { describe, expect, test } from "bun:test";
import { Array, Effect, Record, String } from "effect";
import { run } from "../test/harness.ts";
import { FormData, Request, Response } from "./fetch.ts";
import { URL, URLSearchParams } from "./url.ts";

const wpt = `${import.meta.dir}/../test/wpt/url`;

interface Expected {
  readonly input: string;
  readonly base: string | null;
  readonly failure?: boolean;
  readonly [property: string]: unknown;
}

const properties = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"] as const;

describe("URL parsing (urltestdata.json)", () => Effect.runPromise(Effect.gen(function* () {
  const data = (yield* Effect.promise(() => Bun.file(`${wpt}/urltestdata.json`).json())) as ReadonlyArray<Expected | string>;
  for (const expected of data) {
    if (typeof expected === "string") continue;
    const name = `<${expected.input}> against <${expected.base}>`;
    test(name, () => {
      const base = expected.base ?? undefined;
      if (expected.failure === true) {
        expect(() => new URL(expected.input, base)).toThrow(TypeError);
        expect(URL.canParse(expected.input, base)).toBe(false);
        return;
      }
      const url = new URL(expected.input, base);
      const given = Array.filter(properties, (key) => key in expected);
      const actual = Record.fromEntries(Array.map(given, (key) => [key, url[key]] as const));
      const wanted = Record.fromEntries(Array.map(given, (key) => [key, String.String(expected[key])] as const));
      expect(actual).toEqual(wanted);
      if ("searchParams" in expected) expect(url.searchParams.toString()).toBe(expected.searchParams as string);
    });
  }
})));

describe("URL setters (setters_tests.json)", () => Effect.runPromise(Effect.gen(function* () {
  const data = (yield* Effect.promise(() => Bun.file(`${wpt}/setters_tests.json`).json())) as Record.ReadonlyRecord<
    string,
    ReadonlyArray<{ readonly href: string; readonly new_value: string; readonly expected: Record.ReadonlyRecord<string, string>; readonly comment?: string }>
  >;
  for (const [setter, cases] of Record.toEntries(data)) {
    if (setter === "comment") continue;
    for (const { href, new_value, expected, comment } of cases) {
      const name = `${setter} = <${new_value}> on <${href}>`;
      test(comment === undefined ? name : `${name}: ${comment}`, () => {
        const url = new URL(href);
        // The setter's name comes from the data: URL's properties by name, as the WPT file reads and writes them.
        const properties = url as unknown as { [property: string]: string };
        properties[setter] = new_value;
        const actual = Record.fromEntries(Array.map(Record.keys(expected), (key) => [key, properties[key]] as const));
        expect(actual).toEqual(expected);
      });
    }
  }
})));

describe("domain to ASCII (toascii.json)", () => Effect.runPromise(Effect.gen(function* () {
  const data = (yield* Effect.promise(() => Bun.file(`${wpt}/toascii.json`).json())) as ReadonlyArray<{ readonly input: string; readonly output: string | null } | string>;
  for (const expected of data) {
    if (typeof expected === "string") continue;
    test(`<${expected.input}>`, () => {
      // As the host of a URL, the way the WPT file itself runs it.
      const url = URL.parse(`https://${expected.input}/x`);
      expect(url?.hostname ?? null).toBe(expected.output);
    });
  }
})));

// urlencoded-parser.any.js reads bodies with `formData()`: our Request, Response and FormData stand in for Bun's.
run(wpt, { URL, URLSearchParams, FormData, Request, Response });
