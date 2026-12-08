// `Headers`, `FormData`, bodies and the abort and event classes against the web-platform-tests
// (`test/wpt/fetch`, `test/wpt/xhr` and `test/wpt/dom`, from WPT commit 7901dcf, under `test/wpt/LICENSE.md`), run
// as they are (`test/harness.ts`). `fetch` itself needs the JDK: `apps/runtimes/paper/test/runtime.e2e.ts` covers it.
import { AbortController, AbortSignal, DOMException, Event, EventTarget } from "./abort.ts";
import { FormData, Headers, Request, Response } from "./fetch.ts";
import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, String } from "effect";
import { run } from "../test/harness.ts";

const wpt = `${import.meta.dir}/../test/wpt`;
const web = { AbortController, AbortSignal, DOMException, Event, EventTarget, FormData, Headers, Request, Response };
/** Cases that need `Blob` or `File`, which this runtime has not. (`xhr/formdata/foreach.any.js` makes a File up front, so it is not vendored.) */
const needsBlob = (name: string) => String.includes(name, "Blob") || name === "Consume multipart/form-data headers case-insensitively";

run(`${wpt}/fetch`, web, needsBlob);
run(`${wpt}/xhr`, web, needsBlob);
run(`${wpt}/dom`, web);

// WPT sends multipart bodies to a server to check them; here our encoding is read back by Bun's own parser
// and ours, with the names and values HTML escapes and normalizes.
describe("multipart/form-data", () => {
  const form = () => {
    const formData = new FormData();
    formData.append("player", "Alex");
    formData.append('quote"d\r\nname', "line\nbreak\rand é");
    formData.append("player", "");
    return formData;
  };
  const expected: [string, string][] = [
    ["player", "Alex"],
    ['quote"d\r\nname', "line\r\nbreak\r\nand é"],
    ["player", ""],
  ];

  test("Bun's parser reads what a FormData body sends", () =>
    Effect.runPromise(Effect.gen(function* () {
      // Bun leaves HTML's escapes in names (`%22`, `%0D%0A`) as they are, so it gets names that need none.
      const formData = new FormData();
      formData.append("player", "Alex");
      formData.append("text", "line\nbreak\rand é");
      const response = new Response(formData);
      const contentType = response.headers.get("content-type") ?? "";
      const bytes = yield* Effect.promise(() => response.arrayBuffer());
      const parsed = yield* Effect.promise(() => new globalThis.Response(bytes, { headers: { "content-type": contentType } }).formData());
      expect([...parsed.entries()]).toEqual([["player", "Alex"], ["text", "line\r\nbreak\r\nand é"]]);
    })));

  test("formData() reads it back", () =>
    Effect.runPromise(Effect.gen(function* () {
      const parsed = yield* Effect.promise(() => new Response(form()).formData());
      expect([...parsed]).toEqual(expected);
    })));

  test("a file part is refused: there is no File", () =>
    Effect.runPromise(Effect.gen(function* () {
      const native = new globalThis.FormData();
      native.append("upload", new Blob(["x"]), "x.txt");
      const body = new globalThis.Response(native);
      const bytes = yield* Effect.promise(() => body.arrayBuffer());
      const ours = new Response(bytes, { headers: { "content-type": body.headers.get("content-type") ?? "" } });
      const exit = yield* Effect.exit(Effect.promise(() => ours.formData()));
      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value).toBeInstanceOf(TypeError);
    })));
});
