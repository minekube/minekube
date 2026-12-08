/**
 * The changelog page in a real browser (`bun run check:changelog-layout` after `bun run build`): the timeline matches
 * Cloudflare's rail geometry on desktop, after filtering, with sticky dates, and collapses on mobile. Serves dist/ with
 * `astro preview` unless something already serves the changelog on the port, and drives the local Chrome through
 * Playwright.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Array, Config, Console, Effect, FileSystem, Option, Schedule, Stream } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type Browser, chromium, type Page } from "playwright-core";
import { announces, type EntryGeometry, type Geometry, readGeometry, stickyDate, tallEntry } from "./changelog-geometry.ts";
import { CheckFailed, root } from "./Check.ts";

const host = "127.0.0.1";

const check = (condition: boolean, message: string) => (condition ? Effect.void : Effect.fail(CheckFailed.make({ message })));
const close = (actual: number, expected: number, message: string, tolerance = 1) =>
  check(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected.toFixed(2)}, received ${actual.toFixed(2)}`);
const same = <A extends string | number | boolean>(actual: A, expected: A, message: string) =>
  check(actual === expected, `${message}: expected ${expected}, received ${actual}`);

/** A Playwright call, its failure the check's. */
const browser = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => CheckFailed.make({ message: `${what}: ${globalThis.String(cause)}` }) });

const assertCloudflareRail = Effect.fn(function* (geometry: Geometry, viewport: string) {
  const { entries } = geometry;
  yield* check(entries.length > 1, `${viewport}: expected multiple visible changelog entries`);
  yield* same(Array.filter(entries, (entry) => entry.end).length, 1, `${viewport}: exactly one final rail segment`);
  const last: EntryGeometry | undefined = Option.getOrUndefined(Array.last(entries));
  yield* check(last?.end === true, `${viewport}: final visible entry owns the fading rail segment`);

  for (const entry of entries) {
    yield* close(entry.railX, entry.nodeX, `${viewport}: rail/node x alignment for ${entry.date}`);
    yield* close(entry.railStart, entry.nodeY, `${viewport}: rail starts at its node for ${entry.date}`);
    yield* close(entry.nodeWidth, 11, `${viewport}: Cloudflare node size for ${entry.date}`);
    yield* close(entry.dateSlotWidth, 148, `${viewport}: date gutter width (fits a full 'September 28, 2026' label) for ${entry.date}`);
    yield* close(entry.entryLeft - entry.dateRight, 28, `${viewport}: Cloudflare date-to-rail gap for ${entry.date}`);
    yield* close(entry.bodyLeft - entry.entryLeft, 64, `${viewport}: Cloudflare body indent for ${entry.date}`);
    yield* close(entry.bodyWidth, 640, `${viewport}: Cloudflare reading width for ${entry.date}`);
    yield* close((entry.dateTop + entry.dateBottom) / 2, entry.nodeY, `${viewport}: date/node vertical alignment for ${entry.date}`);
    yield* same(entry.railDisplay, "block", `${viewport}: entry rail is visible`);
    yield* same(entry.nodeDisplay, "block", `${viewport}: entry node is visible`);
  }

  for (let index = 0; index < entries.length - 1; index += 1) {
    const entry = entries[index];
    const next = entries[index + 1];
    if (entry !== undefined && next !== undefined) yield* close(entry.railEnd, next.railStart, `${viewport}: seamless entry-to-entry rail at index ${index}`);
  }

  yield* close(last?.railBottom ?? -1, 0, `${viewport}: final segment ends inside its entry`);
  yield* check(/linear-gradient/.test(last?.railBackground ?? ""), `${viewport}: final rail fades like Cloudflare's`);
});

/** Serves dist/ on the port until the scope closes, unless something already serves the changelog there. */
const serve = Effect.fn(function* (baseURL: string, port: number) {
  const client = yield* HttpClient.HttpClient;
  const ready = client.get(`${baseURL}/changelog/`).pipe(
    Effect.map((response) => response.status >= 200 && response.status < 300),
    Effect.orElseSucceed(() => false),
  );
  if (yield* ready) return;

  // --ignore-lock keeps this one-off server in the foreground (Astro backgrounds preview servers it thinks an agent
  // started), so the check owns it and stops it with the scope.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const server = yield* spawner.spawn(ChildProcess.make("bun", ["--bun", "astro", "preview", "--ignore-lock", "--host", host, "--port", `${port}`], {
    cwd: root,
    env: { NO_COLOR: "1" },
    extendEnv: true,
    stdin: "ignore",
  }));
  const output: string[] = [];
  yield* Effect.forkScoped(server.all.pipe(Stream.decodeText(), Stream.runForEach((text) => Effect.sync(() => output.push(text)))));

  // up to 30 s: a loaded machine (or CI runner) can take well over 8 s to start the server
  const started = yield* ready.pipe(
    Effect.filterOrFail((ok) => ok, () => CheckFailed.make({ message: "not ready" })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
    Effect.raceFirst(Effect.as(server.exitCode, false)),
    Effect.orElseSucceed(() => false),
  );
  if (!started) return yield* CheckFailed.make({ message: `Preview server did not become ready.\n${Array.join(output, "")}` });
});

/** The browser for the check, closed with the scope. */
const launch = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const chromePath = yield* Config.option(Config.String("CHROME_PATH"));
  const candidates = [
    ...Option.toArray(chromePath),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = yield* Effect.findFirst(candidates, (candidate) => fs.exists(candidate));
  if (Option.isNone(found)) return yield* CheckFailed.make({ message: `Chrome was not found. Checked: ${Array.join(candidates, ", ")}` });
  // Chrome's sandbox does not start as root (CI containers)
  const asRoot = (process.getuid?.() ?? -1) === 0;
  return yield* Effect.acquireRelease(
    browser("launch Chrome", () => chromium.launch({ executablePath: found.value, headless: true, args: asRoot ? ["--no-sandbox"] : [] })),
    (opened: Browser) => Effect.promise(() => opened.close()),
  );
});

const geometryOf = (page: Page) => browser("measure the changelog", () => page.evaluate(readGeometry));

Effect.gen(function* () {
  const port = yield* Config.Number("CHANGELOG_TEST_PORT").pipe(Config.withDefault(4174));
  const baseURL = `http://${host}:${port}`;
  yield* serve(baseURL, port);
  const chrome = yield* launch();

  const page = yield* browser("open a page", () => chrome.newPage({ viewport: { width: 1440, height: 1200 } }));
  yield* browser("load the changelog", () => page.goto(`${baseURL}/changelog/`, { waitUntil: "networkidle" }));
  yield* browser("wait for entries", () => page.waitForSelector(".changelog-entry"));

  const desktop = yield* geometryOf(page);
  yield* same(desktop.columnWidth, 768, "desktop: Cloudflare reading column is 768px");
  yield* close(desktop.columnLeft, desktop.feedLeft, "desktop: feed shares the column left edge");
  yield* same(desktop.entries.length, 97, "desktop: every update becomes exactly one timeline entry");
  yield* assertCloudflareRail(desktop, "desktop");
  yield* same(
    Array.join(Array.map(Array.take(desktop.entries, 3), (entry) => entry.date), " | "),
    "December 3, 2026 | December 1, 2026 | November 30, 2026",
    "desktop: the newest entries lead the page with their release date, repeating for same-day entries like Cloudflare",
  );
  const legacy = yield* browser("count legacy rail elements", () => page.locator(".changelog-date-rail, .changelog-date-node").count());
  yield* same(legacy, 0, "desktop: legacy grouped rail elements are gone");

  const tall = yield* browser("find a tall entry", () => page.evaluate(tallEntry));
  yield* browser("scroll into the entry", () => page.evaluate((top) => scrollTo(0, top + 80), tall.top));
  yield* Effect.sleep("100 millis");
  const sticky = yield* browser("measure the sticky date", () => page.locator(".changelog-entry").nth(tall.index).evaluate(stickyDate));
  yield* same(sticky.position, "sticky", "desktop: date remains sticky within its individual update");
  yield* close(sticky.top, sticky.configuredTop, "desktop: active date sticks below navigation");
  yield* check(sticky.top >= sticky.slotTop && sticky.bottom <= sticky.slotBottom, "desktop: sticky date stays inside its update");

  yield* browser("scroll to the top", () => page.evaluate(() => scrollTo(0, 0)));
  yield* browser("filter by Gate", () => page.locator(".changelog-filter select").selectOption("Gate"));
  yield* browser("wait for the filter", () => page.waitForFunction(announces, "39 updates"));
  const filtered = yield* geometryOf(page);
  yield* same(filtered.entries.length, 39, "filtered desktop: only Gate updates remain");
  yield* check(Array.every(filtered.entries, (entry) => entry.product === "Gate"), "filtered desktop: every update is Gate");
  yield* assertCloudflareRail(filtered, "filtered desktop");

  yield* browser("resize to a phone", () => page.setViewportSize({ width: 390, height: 1000 }));
  yield* browser("reload", () => page.reload({ waitUntil: "networkidle" }));
  yield* browser("wait for entries", () => page.waitForSelector(".changelog-entry"));
  const mobile = yield* geometryOf(page);
  yield* same(mobile.viewportWidth, 390, "mobile: browser uses the requested viewport");
  yield* check(mobile.documentWidth <= mobile.viewportWidth, "mobile: changelog does not overflow horizontally");
  yield* check(Array.every(mobile.entries, (entry) => entry.railDisplay === "none" && entry.nodeDisplay === "none"), "mobile: Cloudflare rail and nodes collapse away");
  yield* check(Array.every(mobile.entries, (entry) => entry.datePosition === "static"), "mobile: dates stack above entry content");
  yield* check(Array.every(mobile.entries, (entry) => Math.abs(entry.bodyLeft - entry.entryLeft) <= 1), "mobile: entry content uses the full narrow column");

  yield* Console.log("Changelog matches Cloudflare rail geometry on desktop, filtering, sticky dates, and mobile.");
}).pipe(Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer]), BunRuntime.runMain);
