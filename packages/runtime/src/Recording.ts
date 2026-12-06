// Java types here are the JDK's, which every generated platform package (`@minekube/paper-types`,
// `@minekube/minecraft-types`) declares; the bundle's platform package provides them.
import { Array, Cause, DateTime, Effect, Layer, Number, Schema, String } from "effect";
import { MessageLog } from "effect/ui";
import type { Host } from "./host.ts";
import * as Jvm from "./Jvm.ts";
import { byteLength, encode } from "./utf8.ts";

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

const signed = (byte: number) => (byte > 127 ? byte - 256 : byte);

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
 * It tries again every {@link retryTicks} ticks, holding what is logged meanwhile, and once a write works
 * it finishes the line the failed write left half written, writes what it held, and reports that it
 * resumed. Past {@link held} characters it lets the oldest entries go, and says how many it lost.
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
      const helloLine = (yield* Schema.encodeEffect(Schema.fromJsonString(MessageLog.Wire))(hello(wireHost)).pipe(Effect.orDie)) + "\n";

      /** Starts the file with `Hello`, deleting the oldest recordings past {@link kept}. */
      const create = Effect.gen(function* () {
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
      });
      /** Appends `text`, whose first `offset` UTF-8 bytes are in the file already. */
      const appendFrom = (text: string, offset: number) =>
        offset === 0
          ? Jvm.attempt(Files, (files) => files.writeString(file, text, StandardOpenOption.APPEND))
          : Jvm.attempt(Files, (files) =>
            files.write(file, Java.to(Array.map(Array.fromIterable(encode(text).subarray(offset)), signed), "byte[]"), StandardOpenOption.APPEND));

      const encoder = MessageLog.makeEncoder({ onWarning: (message) => host.log(`recording: ${message}`) });
      let created = false;
      /** UTF-8 bytes the file is known to hold. */
      let written = 0;
      /** Lines taken for a write that failed: the file may end in their first bytes. */
      let unfinished: string | undefined;
      let pending: string[] = [];
      let pendingLength = 0;
      let lost = 0;
      let stopped = false;
      let wait = 0;

      /** Writes the unfinished lines, else the pending ones, as one chunk. */
      const writeChunk = Effect.gen(function* () {
        if (!created) {
          yield* create;
          created = true;
          written = byteLength(helloLine);
        }
        if (unfinished === undefined) {
          if (pending.length === 0) return;
          unfinished = Array.join(pending, "\n") + "\n";
          pending = [];
          pendingLength = 0;
        }
        const chunk = unfinished;
        const length = byteLength(chunk);
        // A write that failed may have written some of `chunk`: only the rest goes after it.
        const offset = stopped ? Number.clamp((yield* Jvm.attempt(Files, (files) => files.size(file))) - written, { minimum: 0, maximum: length }) : 0;
        yield* appendFrom(chunk, offset);
        written += length;
        unfinished = undefined;
      });
      const flush = Effect.suspend(() => {
        if (stopped && --wait > 0) return Effect.void;
        return Effect.gen(function* () {
          yield* writeChunk;
          if (!stopped) return;
          stopped = false;
          host.report(lost === 0 ? "recording resumed" : `recording resumed, without ${lost} entries it could not hold`);
          lost = 0;
          // What was logged while it was stopped.
          yield* writeChunk;
        }).pipe(Effect.catch((error) =>
          Effect.sync(() => {
            if (!stopped) host.report(`recording stopped: ${error.toString()}; it resumes once it can write again`);
            stopped = true;
            wait = retryTicks;
          })
        ));
      });

      // The tick task runs outside any fiber.
      const context = yield* Effect.context<never>();
      const run = Effect.runSyncWith(context);
      yield* Effect.acquireRelease(
        Effect.sync(() => host.schedule(1, 1, () => run(flush))),
        (task) =>
          Effect.andThen(
            Effect.sync(() => {
              task.close();
              wait = 0; // one last try, whenever it tried before
            }),
            flush,
          ),
      );
      yield* flush;

      return {
        enabled: true,
        record: (entry) => {
          const tick = host.getGameTime();
          // oxlint-disable-next-line effecttsgo/global-json -- once per logged entry, on the event path: the encoder has made it JSON values, and stringifying them cannot throw.
          const line = JSON.stringify(tick === null ? encoder.encode(entry) : { ...encoder.encode(entry), tick });
          pending.push(line);
          pendingLength += line.length;
          if (pendingLength > held) {
            const dropped = pending.splice(0, Math.ceil(pending.length / 2));
            lost += dropped.length;
            pendingLength -= Array.reduce(dropped, 0, (sum, gone) => sum + gone.length);
          }
          // A failed instance shows its fallback silently; tell the developer in chat and the log.
          if (entry._tag === "Failed") host.report(`${entry.path} failed in ${entry.in}: ${Cause.pretty(entry.cause)}`);
        },
      } satisfies MessageLog.MessageLog;
    }),
  );
