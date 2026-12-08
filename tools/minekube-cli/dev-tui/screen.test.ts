/**
 * The full-screen view drawn by OpenTUI in memory, at the sizes a terminal often has (80×24, 100×30, 160×50), in each
 * state a person sees: starting, running, a failed build, the console, the deploy's question, and a terminal too
 * small. Each frame is a snapshot, so a change to the view shows as text; and no row may spill past the screen.
 */
import { describe, expect, test } from "bun:test";
import { Array, Effect, Layer, Stream, String } from "effect";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import type { DevEvent } from "../dev-events.ts";
import { Acts } from "./act.ts";
import { buildFailed, deploying, leavingPlan, noon, noTarget, plan, props, running, starting, versions } from "./fixtures.ts";
import type { Setup } from "../deploy-setup.ts";
import { Message, type Model, type Plan, type Props } from "./model.ts";
import { DevFeed, DevScreen } from "./screen.ts";

type App = OpenTuiTest.MountedApp<Model, Message, Props>;

const sizes = [
  { columns: 80, rows: 24 },
  { columns: 100, rows: 30 },
  { columns: 160, rows: 50 },
] as const;

/** The view, fed `events`, after `steps`; its frame. */
const frame = ({ events, size, steps = () => Effect.void, planned = plan, setup }: {
  readonly events: ReadonlyArray<DevEvent>;
  readonly size: { readonly columns: number; readonly rows: number };
  readonly steps?: (app: App) => Effect.Effect<void>;
  readonly planned?: Plan;
  /** What `d` needs first, in place of `planned`. */
  readonly setup?: Setup;
}) =>
  Effect.gen(function* () {
    const app = yield* OpenTuiTest.mount(DevScreen, props(size), { width: size.columns, height: size.rows });
    yield* app.settle;
    yield* steps(app);
    yield* app.settle;
    return yield* app.render;
  }).pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
    Effect.provide([
      Layer.succeed(DevFeed, Stream.fromIterable(Array.map(events, (event, index) => Message.Event({ event, at: noon + index * 1000 })))),
      Acts.toLayer(({ act }) =>
        act._tag === "Plan"
          ? Stream.make(setup === undefined ? Message.Planned({ plan: planned }) : Message.NeedsSetup({ setup }))
          : act._tag === "List"
          ? Stream.make(Message.Listed({ versions }))
          : Stream.empty
      ),
    ]),
  );

/** Every row of `text` as wide as the screen, none wider. */
const fits = (text: string, columns: number) => Array.every(String.split(text, "\n"), (line) => Bun.stringWidth(line) <= columns);

const press = (key: string) => (app: App) => Effect.andThen(app.pressKey(key), app.settle);

describe.each(sizes)("the view at $columns columns, $rows rows", (size) => {
  test("starting", () =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: starting, size });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("mk dev");
      expect(text).toContain("Building the bundles and starting the servers");
      expect(text).toMatchSnapshot();
    })));

  test("running", () =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("dev.localhost:26065");
      expect(text).toContain("Swapped game 9c8b7a65 into main in 540 ms");
      // A client's routine line is not in All.
      expect(text).not.toContain("Reloading ResourceManager");
      expect(text).toMatchSnapshot();
    })));

  test("build failed", () =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: buildFailed, size });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("game did not build");
      expect(text).toMatchSnapshot();
    })));

  test("console", () =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({
        events: running,
        size,
        steps: (app) => Effect.gen(function* () {
          yield* press("/")(app);
          yield* app.typeText("list");
        }),
      });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("main › list");
      expect(text).toMatchSnapshot();
    })));

  test("deploy confirm", () =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size, steps: press("d") });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("prod (every server in play)");
      expect(text).toContain("Enter deploys");
      expect(text).toMatchSnapshot();
    })));
});

describe("deploys and versions", () => {
  test.each(sizes)("a deploy that takes a bundle off, at $columns columns", (size) =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size, steps: press("d"), planned: leavingPlan });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("Enter deploys, and takes them off");
      expect(text).toMatchSnapshot();
    })));

  test.each(sizes)("d without a target, at $columns columns", (size) =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size, steps: press("d"), setup: noTarget });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("A target is a named destination");
      expect(text).toContain('prod: { network: "play", selector: "*" },');
      expect(text).toContain("deploy docs");
      expect(text).toMatchSnapshot();
    })));

  test.each(sizes)("a deploy on its way, at $columns columns", (size) =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: deploying, size });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("Deployed version 7d1e2f3a4b5c");
      expect(text).toMatchSnapshot();
    })));

  test.each(sizes)("the versions, at $columns columns", (size) =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size, steps: press("v") });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toContain("0b1c2d3e4f5a");
      expect(text).toContain("rolls back to it");
      expect(text).toMatchSnapshot();
    })));
});

describe("a small terminal", () => {
  test.each([
    { columns: 50, rows: 14 },
    { columns: 30, rows: 8 },
  ])("at $columns columns, $rows rows", (size) =>
    Effect.runPromise(Effect.gen(function* () {
      const text = yield* frame({ events: running, size });
      expect(fits(text, size.columns)).toBe(true);
      expect(text).toMatchSnapshot();
    })));
});
