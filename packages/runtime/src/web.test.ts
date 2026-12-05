// `Headers` and the abort and event classes against the web-platform-tests (`test/wpt/fetch` and
// `test/wpt/dom`, from WPT commit 7901dcf, under `test/wpt/LICENSE.md`), run as they are
// (`test/harness.ts`). `fetch` itself needs the JDK: `apps/paper-runtime/test/runtime.e2e.ts` covers it.
import { AbortController, AbortSignal, DOMException, Event, EventTarget } from "./abort.ts";
import { Headers, Request, Response } from "./fetch.ts";
import { run } from "../test/harness.ts";

const wpt = `${import.meta.dir}/../test/wpt`;
const web = { AbortController, AbortSignal, DOMException, Event, EventTarget, Headers, Request, Response };

run(`${wpt}/fetch`, web);
run(`${wpt}/dom`, web);
