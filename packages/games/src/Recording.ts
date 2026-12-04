/// <reference types="@minekube/paper" />
import { Jvm } from "@minekube/runtime";
import { Cause, DateTime, Effect, Layer } from "effect";
import { MessageLog } from "effect/ui";
import { Paper } from "./Paper.ts";

/** The first line of every recording: the Wire's `Hello`, as `effect-ui-devtools` expects it on `/log`. */
export const hello: MessageLog.Wire = { _tag: "Hello", version: MessageLog.wireVersion, host: "server" };

/** Recordings kept per game: every revision starts one, and older ones are deleted when it does. */
export const kept = 50;

/**
 * Records the game's message log to `<plugin data>/recordings/<game>/<start>-<revision>.ndjson`,
 * one Wire frame per line. The same file is the replay input for `Story.fromLog` and the live
 * feed `mk server` streams to the Effect UI devtools.
 *
 * Entries are encoded when they are logged and written once per tick, off the event path, and
 * once more when the game stops, so a recording ends with the revision's `Unmounted`. The newest
 * {@link kept} recordings of a game are kept. A recording that cannot be written turns itself off and
 * reports why; the game runs on.
 */
export const layer: Layer.Layer<never, never, Paper> = Layer.effect(
  MessageLog.MessageLog,
  Effect.gen(function* () {
    const { host, plugin } = yield* Paper;
    const Files = Java.type("java.nio.file.Files");
    const StandardOpenOption = Java.type("java.nio.file.StandardOpenOption");
    const started = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
    const directory = plugin.getDataFolder().toPath().resolve("recordings").resolve(host.getId());
    const file = directory.resolve(`${started}-${host.getRevision()}.ndjson`);
    const off = (error: java.io.IOException) => Effect.sync(() => host.report(`recording off: ${error.toString()}`));
    const append = (lines: string) => Jvm.attempt(Files, (files) => files.writeString(file, lines, StandardOpenOption.APPEND));

    const ready = yield* Effect.gen(function* () {
      yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
      // Names start with the ISO start time, so they sort oldest first.
      const existing = Java.from(directory.toFile().list())
        .map(String)
        .filter((name) => name.endsWith(".ndjson"))
        .sort();
      for (const name of existing.slice(0, Math.max(0, existing.length - (kept - 1)))) {
        yield* Jvm.attempt(Files, (files) => files.deleteIfExists(directory.resolve(name)));
      }
      yield* Jvm.attempt(Files, (files) =>
        files.writeString(file, JSON.stringify(hello) + "\n", StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING));
    }).pipe(Effect.as(true), Effect.catch((error) => Effect.as(off(error), false)));
    if (!ready) return { enabled: false, record: () => undefined } satisfies MessageLog.MessageLog;

    const encoder = MessageLog.makeEncoder({ onWarning: (message) => host.log(`recording: ${message}`) });
    let pending: Array<string> = [];
    let failed = false;
    // Runs from the tick task and the final close, outside any fiber.
    const flush = () => {
      if (failed || pending.length === 0) return;
      const lines = pending.join("\n") + "\n";
      pending = [];
      Effect.runSync(append(lines).pipe(Effect.catch((error) => {
        failed = true;
        return off(error);
      })));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => host.schedule(1, 1, flush)),
      (task) => Effect.sync(() => {
        task.close();
        flush();
      }),
    );

    return {
      enabled: true,
      record: (entry) => {
        pending.push(JSON.stringify(encoder.encode(entry)));
        // A failed instance shows its fallback silently; tell the developer in chat and the log.
        if (entry._tag === "Failed") host.report(`${entry.path} failed in ${entry.in}: ${Cause.pretty(entry.cause)}`);
      },
    } satisfies MessageLog.MessageLog;
  }),
);
