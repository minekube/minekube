// The abort and event classes against the web-platform-tests (`test/wpt/dom`, from WPT commit 7901dcf, under
// `test/wpt/LICENSE.md`), run as they are (`test/harness.ts`).
import { AbortController, AbortSignal, DOMException, Event, EventTarget } from "./abort.ts";
import { run } from "../test/harness.ts";

const wpt = `${import.meta.dir}/../test/wpt`;

run(`${wpt}/dom`, { AbortController, AbortSignal, DOMException, Event, EventTarget });
