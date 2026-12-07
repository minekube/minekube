// Java types here are the JDK's, which every generated platform package (`@minekube/paper-types`,
// `@minekube/minecraft-types`) declares; the bundle's platform package provides them.
import { Array, Cause, DateTime, Effect, Layer, Schema, String } from "effect";
import { MessageLog } from "effect/ui";
import type { Host } from "./host.ts";
import * as Jvm from "./Jvm.ts";
import { type Sink, writer } from "./recordingFile.ts";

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

/** Platform ticks a stopped recording waits before it tries to write again: about a second. */
export const retryTicks = 20;

/** Characters of entries a stopped recording holds until it can write them; past that the oldest half goes. */
export const held = 8 * 1024 * 1024;

/**
 * Records a bundle's message log to `<directory>/<bundle>/<start>-<revision>.ndjson`, one Wire
 * frame per line. Every entry also carries `tick`, the world's game time when it happened, the clock
 * the server and its clients share (see `Host.getGameTime`); Wire decoders ignore it. The same file is the replay input for `Story.fromLog` and the live feed
 * `mk server` streams to the Effect UI devtools.
 *
 * Entries are encoded when they are logged and written once per tick, off the event path, and
 * once more when the bundle stops, so a recording ends with the revision's `Unmounted`. The newest
 * {@link kept} recordings of a bundle are kept.
 *
 * A recording that cannot be written, such as on a full disk, stops and reports why; the bundle runs on.
 * The file keeps only whole lines: what a failed write left is cut off again. It tries again every
 * {@link retryTicks} ticks, holding what is logged meanwhile, and once a write works it writes what it
 * held and reports that it resumed. Past {@link held} characters it lets the oldest entries go and says
 * how many, and when the bundle stops it says how many entries it could not write.
 */
export const layer = ({ host, directory: recordings, wireHost }: Options): Layer.Layer<never> =>
  Layer.effect(
    MessageLog.MessageLog,
    Effect.gen(function* () {
      // This module also loads in bun test, where GraalJS's Java is missing: the classes are looked up once per
      // recording, as the layer is built on the runtime.
      /* oxlint-disable minekube/java-type */
      const Files = Java.type("java.nio.file.Files");
      const FileChannel = Java.type("java.nio.channels.FileChannel");
      const StandardOpenOption = Java.type("java.nio.file.StandardOpenOption");
      /* oxlint-enable minekube/java-type */
      const now = yield* DateTime.now;
      const started = String.replaceAll(DateTime.formatIso(now), ":", "-");
      const directory = recordings.resolve(host.getId());
      const file = directory.resolve(`${started}-${host.getRevision()}.ndjson`);
      const helloLine = (yield* Schema.encodeEffect(Schema.fromJsonString(MessageLog.Wire))(hello(wireHost)).pipe(Effect.orDie)) + "\n";
      const size = Jvm.attempt(Files, (files) => files.size(file));

      const sink: Sink<java.io.IOException> = {
        /** Starts the file with `Hello`, deleting the oldest recordings past {@link kept}. */
        create: Effect.gen(function* () {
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
            files.writeString(file, helloLine, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING));
          return yield* size;
        }),
        // Java encodes the text; the file's size says where its whole lines end.
        append: (lines) => Effect.andThen(Jvm.attempt(Files, (files) => files.writeString(file, lines, StandardOpenOption.APPEND)), size),
        truncate: (whole) =>
          Effect.scoped(Effect.gen(function* () {
            const channel = yield* Jvm.acquire(FileChannel, (channels) => channels.open(file, StandardOpenOption.WRITE));
            yield* Jvm.attempt(channel, (open) => open.truncate(whole));
          })),
      };
      const recording = writer({ sink, retryTicks, held, report: (message) => host.report(message) });
      const encoder = MessageLog.makeEncoder({ onWarning: (message) => host.log(`recording: ${message}`) });

      // The tick task runs outside any fiber.
      const context = yield* Effect.context<never>();
      const run = Effect.runSyncWith(context);
      yield* Effect.acquireRelease(
        Effect.sync(() => host.schedule(1, 1, () => run(recording.flush))),
        (task) => Effect.andThen(Effect.sync(() => task.close()), recording.close),
      );
      yield* recording.flush;

      return {
        enabled: true,
        record: (entry) => {
          const tick = host.getGameTime();
          // oxlint-disable-next-line effecttsgo/global-json -- once per logged entry, on the event path: the encoder has made it JSON values, and stringifying them cannot throw.
          const line = JSON.stringify(tick === null ? encoder.encode(entry) : { ...encoder.encode(entry), tick });
          recording.add(line);
          // A failed instance shows its fallback silently; tell the developer in chat and the log.
          if (entry._tag === "Failed") host.report(`${entry.path} failed in ${entry.in}: ${Cause.pretty(entry.cause)}`);
        },
      } satisfies MessageLog.MessageLog;
    }),
  );
