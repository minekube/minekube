// Java types here are the JDK's, which every generated platform package (`@minekube/paper`,
// `@minekube/minecraft`) declares; the bundle's platform package provides them.
import { Array, Cause, DateTime, Effect, Layer, Schema, String } from "effect";
import { MessageLog } from "effect/ui";
import type { Host } from "./host.ts";
import * as Jvm from "./Jvm.ts";

/** The first line of every recording: the Wire's `Hello`, as `effect-ui-devtools` expects it on `/log`. */
export const hello = (host: MessageLog.WireHost): MessageLog.Wire => ({ _tag: "Hello", version: MessageLog.wireVersion, host });

export interface Options {
  readonly host: Host;
  /** The platform's recordings directory; each bundle records into its own folder in it. */
  readonly directory: java.nio.file.Path;
  /** Where the log comes from, as `Hello` says: `server` for games, `native` for clients. */
  readonly wireHost: MessageLog.WireHost;
}

/** Recordings kept per bundle: every revision starts one, and older ones are deleted when it does. */
export const kept = 50;

/**
 * Records a bundle's message log to `<directory>/<bundle>/<start>-<revision>.ndjson`, one Wire
 * frame per line. Every entry also carries `tick`, the world's game time when it happened, the clock
 * the server and its clients share (see `Host.getGameTime`); Wire decoders ignore it. The same file is the replay input for `Story.fromLog` and the live feed
 * `mk server` streams to the Effect UI devtools.
 *
 * Entries are encoded when they are logged and written once per tick, off the event path, and
 * once more when the bundle stops, so a recording ends with the revision's `Unmounted`. The newest
 * {@link kept} recordings of a bundle are kept. A recording that cannot be written turns itself off
 * and reports why; the bundle runs on.
 */
export const layer = ({ host, directory: recordings, wireHost }: Options): Layer.Layer<never> =>
  Layer.effect(
    MessageLog.MessageLog,
    Effect.gen(function* () {
      const Files = Java.type("java.nio.file.Files");
      const StandardOpenOption = Java.type("java.nio.file.StandardOpenOption");
      const now = yield* DateTime.now;
      const started = String.replaceAll(DateTime.formatIso(now), ":", "-");
      const directory = recordings.resolve(host.getId());
      const file = directory.resolve(`${started}-${host.getRevision()}.ndjson`);
      const off = (error: java.io.IOException) => Effect.sync(() => host.report(`recording off: ${error.toString()}`));
      const append = (lines: string) => Jvm.attempt(Files, (files) => files.writeString(file, lines, StandardOpenOption.APPEND));

      const helloLine = yield* Schema.encodeEffect(Schema.fromJsonString(MessageLog.Wire))(hello(wireHost)).pipe(Effect.orDie);
      const ready = yield* Effect.gen(function* () {
        yield* Jvm.attempt(Files, (files) => files.createDirectories(directory));
        // Names start with the ISO start time, so they sort oldest first.
        const existing = Array.filter(
          Array.map(Java.from(directory.toFile().list()), (name) => String.String(name)),
          (name) => String.endsWith(name, ".ndjson"),
        ).sort();
        for (const name of existing.slice(0, Math.max(0, existing.length - (kept - 1)))) {
          yield* Jvm.attempt(Files, (files) => files.deleteIfExists(directory.resolve(name)));
        }
        yield* Jvm.attempt(Files, (files) =>
          files.writeString(file, helloLine + "\n", StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING));
      }).pipe(Effect.as(true), Effect.catch((error) => Effect.as(off(error), false)));
      if (!ready) return { enabled: false, record: () => undefined } satisfies MessageLog.MessageLog;

      const encoder = MessageLog.makeEncoder({ onWarning: (message) => host.log(`recording: ${message}`) });
      let pending: string[] = [];
      let failed = false;
      const flush = Effect.suspend(() => {
        if (failed || pending.length === 0) return Effect.void;
        const lines = Array.join(pending, "\n") + "\n";
        pending = [];
        return append(lines).pipe(Effect.catch((error) => {
          failed = true;
          return off(error);
        }));
      });
      // The tick task runs outside any fiber.
      const context = yield* Effect.context<never>();
      const run = Effect.runSyncWith(context);
      yield* Effect.acquireRelease(
        Effect.sync(() => host.schedule(1, 1, () => run(flush))),
        (task) => Effect.andThen(Effect.sync(() => task.close()), flush),
      );

      return {
        enabled: true,
        record: (entry) => {
          const tick = host.getGameTime();
          // oxlint-disable-next-line effecttsgo/global-json -- once per logged entry, on the event path: the encoder has made it JSON values, and stringifying them cannot throw.
          pending.push(JSON.stringify(tick === null ? encoder.encode(entry) : { ...encoder.encode(entry), tick }));
          // A failed instance shows its fallback silently; tell the developer in chat and the log.
          if (entry._tag === "Failed") host.report(`${entry.path} failed in ${entry.in}: ${Cause.pretty(entry.cause)}`);
        },
      } satisfies MessageLog.MessageLog;
    }),
  );
