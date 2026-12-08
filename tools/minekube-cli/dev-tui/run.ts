/**
 * Runs the full-screen view of a `mk dev` session: owns the terminal through an OpenTUI renderer, feeds the view the
 * session's events, and does what the view asks (`Acts`) with what `mk dev` gives it. `mk dev` loads this module only
 * for a person at a terminal (`load.ts`), so nothing of OpenTUI loads otherwise.
 */
import { Array, Cause, Clock, Deferred, Effect, Exit, Fiber, Option, Queue, Ref, Schedule, Stream, String } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Renderer } from "effect/ui";
import { OpenTuiHost } from "@effect/ui-opentui";
import { createCliRenderer } from "@opentui/core";
import type { DevEvent, Session } from "../dev-events.ts";
import { stopLine } from "../dev-events.ts";
import { type Action, type Stopping, stoppingLine } from "../dev-session.ts";
import type { Editor, Found } from "../editor.ts";
import { exitNow, givesBackOnExit } from "../processes.ts";
import { Acts } from "./act.ts";
import { reasonOf, TuiUnavailable } from "./load.ts";
import { type Act, Message, type Plan, type Versions } from "./model.ts";
import { NeedsChoice, NeedsSetup } from "../deploy-setup.ts";
import { DevFeed, DevScreen } from "./screen.ts";

/** What the view drives: the keys' actions, the console, deploys and rollbacks, the editor, and how the session stops. */
export interface Controls<R> {
  readonly actions: ReadonlyArray<Action<R>>;
  readonly stopping: Stopping<R>;
  /** Sends a command to a server's console, with its answer or why not. */
  readonly send: (target: string, command: string) => Effect.Effect<string, string, R>;
  /** What `d` would deploy to `target`, or to the only one there is; or why it cannot. */
  readonly plan: (target: string | null) => Effect.Effect<Plan, Refusal, R>;
  /**
   * The fix the setup panel offered: `network` created at `api` where `create`, `target` written to vite.config.ts
   * with it where `write`; then what `d` deploys there.
   */
  readonly setUp: (fix: Fix) => Effect.Effect<Plan, Refusal, R>;
  /** The deploy `plan` showed to `target`, then its rollout, as `DeployProgress` and the lines it printed. */
  readonly deploy: (target: string) => Stream.Stream<DevEvent, never, R>;
  /** Opens `url` in the browser: that it did, or where to open it. */
  readonly open: (url: string) => Effect.Effect<string, never, R>;
  /** The target's versions, for `v`, or why there are none. */
  readonly versions: Effect.Effect<Versions, string, R>;
  /** The target back to a version, then its rollout. */
  readonly rollback: (version: string) => Stream.Stream<DevEvent, never, R>;
  readonly editor: {
    readonly found: Found;
    readonly open: (editor: Editor) => Effect.Effect<string, never, R>;
    readonly remember: (editor: Editor) => Effect.Effect<void, never, R>;
    /** The terminal editor `$VISUAL` or `$EDITOR` names, if it names one. */
    readonly terminal: Option.Option<ReadonlyArray<string>>;
  };
  /** The project's folder, where a terminal editor runs. */
  readonly root: string;
  /** The game's entry file, relative to the project. */
  readonly entry: Option.Option<string>;
}

/** Why `d` cannot deploy: in words, or with the fix the setup panel offers. */
export type Refusal = string | NeedsSetup | NeedsChoice;

/** The fix the setup panel offered, as its `SetUp` act asks it. */
export type Fix = Omit<Extract<Act, { readonly _tag: "SetUp" }>, "_tag">;

/** What `plan` read, as the view's message. */
const planned = (refusal: Refusal): Message =>
  typeof refusal === "string"
    ? Message.PlanFailed({ reason: refusal })
    : refusal._tag === "NeedsSetup"
    ? Message.NeedsSetup({ setup: refusal.setup })
    : Message.NeedsChoice({ targets: refusal.targets });

/** What the terminal gives back if mk ends while the view has it: no mouse reports, the cursor, the main screen. */
const leave = "\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\u001b[0m\u001b[?25h\u001b[?1049l";

/** A session event as the view's message, stamped with when it came. */
const stamped = (event: DevEvent) => Effect.map(Clock.currentTimeMillis, (at) => Message.Event({ event, at }));

/**
 * Shows the session `events` until it is stopped (Ctrl-C or `x`, then the session's parts stopping) and gives the
 * terminal back. A session that fails stays on screen with why until `x`; then the failure is this effect's. It
 * returns what stopping told, for the screen it gives back. Where OpenTUI cannot take the terminal it fails with
 * `TuiUnavailable` before it reads any event, so the lines can show the session in its place.
 */
export const run = Effect.fn("devTui")(function* <E, R>(events: Stream.Stream<DevEvent, E, R>, controls: Controls<R>) {
  const context = yield* Effect.context<R | ChildProcessSpawner.ChildProcessSpawner>();
  const feed = yield* Queue.unbounded<Message>();
  const latest = yield* Ref.make(Option.none<Session>());
  const told = yield* Ref.make<ReadonlyArray<DevEvent>>([]);
  const stopAsked = yield* Ref.make(false);
  const ended = yield* Ref.make(Option.none<Exit.Exit<void, E>>());
  const tell = (event: DevEvent) => Ref.update(told, (all) => [...all, event]);
  const warn = (text: string): DevEvent => ({ _tag: "Log", source: "dev", level: "warn", text });

  const destroyed = yield* Deferred.make<void>();
  const renderer = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        createCliRenderer({
          exitOnCtrlC: false,
          exitSignals: [],
          useMouse: true,
          autoFocus: false,
          consoleMode: "disabled",
          openConsoleOnError: false,
          targetFps: 30,
          onDestroy: () => Deferred.doneUnsafe(destroyed, Exit.void),
        }),
      catch: (error) => TuiUnavailable.make({ reason: `the full-screen view could not take the terminal: ${reasonOf(error)}` }),
    }),
    (made) =>
      Effect.promise(() => {
        if (!made.isDestroyed) made.destroy();
        return made.closed;
      }),
  );
  // Also when mk exits without closing this scope: a third Ctrl-C, a crash.
  yield* givesBackOnExit(leave);
  const theme = (yield* Effect.promise(() => renderer.waitForThemeMode(300))) ?? "dark";

  // Selected with the mouse, copied: as a terminal without mouse reporting would let it be.
  renderer.on("selection", (selection: { readonly getSelectedText: () => string } | null) => {
    const text = selection?.getSelectedText() ?? "";
    if (String.trim(text) === "") return;
    renderer.copyToClipboardOSC52(text);
    Queue.offerUnsafe(feed, Message.Told({ text: `Copied ${text.length} characters`, bad: false }));
  });

  const session = yield* Effect.forkScoped(Stream.runForEach(events, (event) =>
    Effect.gen(function* () {
      if (event._tag === "Session") yield* Ref.set(latest, Option.some(event));
      if ((yield* Ref.get(stopAsked)) && stopLine(event)) yield* tell(event);
      const message = yield* stamped(event);
      yield* Queue.offer(feed, message);
    })
  ).pipe(Effect.onExit((exit) =>
    Effect.gen(function* () {
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
        yield* Queue.offer(feed, Message.Ended({ why: null }));
        return;
      }
      yield* Ref.set(ended, Option.some(exit));
      const error = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause);
      const why = (yield* Ref.get(stopAsked)) && Exit.isSuccess(exit) ? null : error === undefined ? "it ended" : error instanceof Error ? error.message : globalThis.String(error);
      yield* Queue.offer(feed, Message.Ended({ why }));
    })
  )));

  const act = (asked: Act): Stream.Stream<Message, never, R | ChildProcessSpawner.ChildProcessSpawner> => {
    switch (asked._tag) {
      case "Run": {
        const action = Array.findFirst(controls.actions, (candidate) => candidate.key === asked.key);
        if (Option.isNone(action)) return Stream.make(Message.Finished({ key: asked.key }));
        return Stream.concat(
          Stream.make(Message.Told({ text: action.value.starting, bad: false })),
          Stream.unwrap(Effect.map(Ref.get(latest), (current) => Stream.mapEffect(action.value.run(current), stamped))),
        ).pipe(Stream.concat(Stream.make(Message.Finished({ key: asked.key }))));
      }
      case "Deploy":
        return Stream.mapEffect(controls.deploy(asked.target), stamped).pipe(Stream.concat(Stream.make(Message.Finished({ key: "d" }))));
      case "SetUp": {
        const { _tag, ...fix } = asked;
        return Stream.fromEffect(controls.setUp(fix).pipe(Effect.match({ onFailure: planned, onSuccess: (plan) => Message.SetUpDone({ plan }) })));
      }
      case "Open":
        return Stream.fromEffect(Effect.map(controls.open(asked.url), (text) => Message.Told({ text, bad: false })));
      case "Rollback":
        return Stream.mapEffect(controls.rollback(asked.version), stamped).pipe(Stream.concat(Stream.make(Message.Finished({ key: "v" }))));
      case "List":
        return Stream.fromEffect(controls.versions.pipe(Effect.match({ onFailure: (reason) => Message.ListFailed({ reason }), onSuccess: (versions) => Message.Listed({ versions }) })));
      case "Send": {
        const line = (level: "info" | "error", text: string): DevEvent => ({ _tag: "Log", source: asked.target, level, text });
        return Stream.concat(
          Stream.fromEffect(stamped(line("info", `› ${asked.command}`))),
          Stream.fromEffect(controls.send(asked.target, asked.command).pipe(
            Effect.match({ onFailure: (why) => line("error", why), onSuccess: (answer) => line("info", answer === "" ? "(no answer)" : answer) }),
            Effect.flatMap(stamped),
          )),
        );
      }
      case "Edit":
        return Stream.fromEffect(Effect.gen(function* () {
          if (asked.remember) yield* controls.editor.remember(asked.editor);
          const opened = yield* controls.editor.open(asked.editor);
          return Message.Told({ text: opened, bad: false });
        }));
      case "EditHere":
        return Stream.fromEffect(editHere({ command: asked.command, file: asked.file }));
      case "Plan":
        return Stream.fromEffect(controls.plan(asked.target).pipe(Effect.match({ onFailure: planned, onSuccess: (plan) => Message.Planned({ plan }) })));
      case "Stop":
        return Stream.fromEffect(Effect.gen(function* () {
          yield* Ref.set(stopAsked, true);
          yield* tell(warn(stoppingLine));
          yield* controls.stopping.request;
          return yield* stamped(warn(stoppingLine));
        }));
      case "Force":
        return Stream.fromEffect(Effect.gen(function* () {
          const why = yield* controls.stopping.force;
          yield* tell(warn(why));
          const message = yield* stamped(warn(why));
          yield* Queue.offer(feed, message);
          yield* Fiber.interrupt(session);
          return message;
        }));
      case "Exit":
        return Stream.fromEffect(exitNow(130));
    }
  };

  /**
   * `file` in the terminal editor `command`: the view gives it the terminal until it exits, then takes it back. A save
   * there swaps in as any other.
   */
  const editHere = ({ command, file }: { readonly command: ReadonlyArray<string>; readonly file: string }) =>
    Effect.gen(function* () {
      const [binary, ...args] = command;
      if (binary === undefined) return Message.Told({ text: "$VISUAL names no command", bad: true });
      yield* Effect.promise(() => renderer.suspend());
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const code = yield* spawner.exitCode(ChildProcess.make(binary, [...args, file], { cwd: controls.root, stdin: "inherit", stdout: "inherit", stderr: "inherit" })).pipe(
        Effect.scoped,
        Effect.result,
      );
      yield* Effect.promise(() => renderer.resume());
      if (code._tag === "Failure") return Message.Told({ text: `${binary} did not start: ${code.failure.message}`, bad: true });
      return Message.Told({ text: code.success === 0 ? `Back from ${binary}` : `${binary} exited with code ${code.success}`, bad: code.success !== 0 });
    });

  const now = yield* Clock.currentTimeMillis;
  const acts = Acts.toLayer(({ act: asked }) => act(asked).pipe(Stream.provideContext(context)));
  const props = {
    columns: renderer.width,
    rows: renderer.height,
    now,
    editor: Option.getOrNull(controls.editor.found.chosen),
    editors: controls.editor.found.all,
    entry: Option.getOrNull(controls.entry),
    terminalEditor: Option.getOrNull(controls.editor.terminal),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    theme,
  };
  yield* Renderer.mount(DevScreen, props, renderer.root).pipe(
    Effect.provide([OpenTuiHost.layerFromRenderer(renderer), acts]),
    // Every second the clock, the "ago"s and a notice's end move.
    Effect.provideService(DevFeed, Stream.merge(Stream.fromQueue(feed), Stream.fromEffectSchedule(Clock.currentTimeMillis, Schedule.spaced("1 second")).pipe(Stream.map((at) => Message.Tick({ now: at }))))),
  );
  yield* Deferred.await(destroyed);

  // The view closed with the session still on, as when its renderer failed: the session stops all the same.
  const over = yield* Ref.get(ended);
  if (Option.isNone(over) && !(yield* Ref.get(stopAsked))) {
    yield* Ref.set(stopAsked, true);
    yield* tell(warn(stoppingLine));
    yield* controls.stopping.request;
  }
  yield* Fiber.await(session);
  const exit = yield* Ref.get(ended);
  if (Option.isSome(exit) && Exit.isFailure(exit.value) && !(yield* Ref.get(stopAsked))) return yield* Effect.failCause(exit.value.cause);
  yield* tell({ _tag: "Log", source: "dev", level: "info", text: "Stopped what mk dev started." });
  return yield* Ref.get(told);
}, Effect.scoped);
