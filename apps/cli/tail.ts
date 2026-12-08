import { Array, type Duration, Effect, FileSystem, Option, Path, Schedule, Stream, String } from "effect";
import { dual } from "effect/Function";

/**
 * How much earlier than the clock `Clock` reads a filesystem may stamp a write, in milliseconds: it takes the time
 * of the kernel's coarse clock, its last tick (4 ms ago at most at Linux's usual 250 Hz, 15.6 ms on Windows), so a
 * file written right after a moment can say it was written before it. A previous run's file never ends this close
 * to the next run's start.
 */
const stampLag = 50;

/** Whether a file last written at `mtime` may have been written at or after `since`, a time of `Clock`. */
const writtenSince = (mtime: Option.Option<Date>, since: number) => Option.exists(mtime, (time) => time.getTime() >= since - stampLag);

/**
 * The complete lines of `file`, from its start and then as they are appended, polled every `every`.
 * A missing file, or one last written before `since` (a previous run's), has no lines yet; a file
 * that shrinks was replaced and is read again from its start.
 */
export const lines: {
  (since?: number, every?: Duration.Input): (file: string) => Stream.Stream<string, never, FileSystem.FileSystem>;
  (file: string, since?: number, every?: Duration.Input): Stream.Stream<string, never, FileSystem.FileSystem>;
} = dual((args) => typeof args[0] === "string", (file: string, since = 0, every: Duration.Input = "250 millis"): Stream.Stream<string, never, FileSystem.FileSystem> =>
  Stream.unwrap(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let offset = 0;
    let partial = "";
    let decoder = new TextDecoder();
    const poll = Effect.gen(function* () {
      const info = yield* fs.stat(file);
      if (since > 0 && !writtenSince(info.mtime, since)) return [];
      const size = Number(info.size);
      if (size < offset) {
        offset = 0;
        partial = "";
        decoder = new TextDecoder();
      }
      if (size === offset) return [];
      // Only what was appended since the last read.
      const bytes = yield* Effect.scoped(Effect.flatMap(fs.open(file), (handle) =>
        Effect.map(handle.readAlloc(size - offset, { position: BigInt(offset) }), Option.getOrElse(() => new Uint8Array()))));
      const text = partial + decoder.decode(bytes, { stream: true });
      offset += bytes.length;
      const complete = String.split(text, "\n");
      partial = complete.pop() ?? "";
      // A line ends with \r\n on Windows; the \r is no part of it.
      return Array.filter(Array.map(complete, (line) => (String.endsWith("\r")(line) ? String.slice(0, -1)(line) : line)), String.isNonEmpty);
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return Stream.fromEffectSchedule(poll, Schedule.spaced(every)).pipe(Stream.flattenIterable);
  })));

export interface Recorded {
  /** The bundle (a game on a server, a client bundle in a client) the recording belongs to. */
  readonly bundle: string;
  readonly file: string;
  /** One Wire frame, as JSON. */
  readonly line: string;
}

/**
 * The lines of every recording under `root` (`<root>/<bundle>/<start>-<revision>.ndjson`) last
 * written at or after `since`, including recordings that start later. Each file's lines keep their order.
 */
export const recordings: {
  (since: number): (root: string) => Stream.Stream<Recorded, never, FileSystem.FileSystem | Path.Path>;
  (root: string, since: number): Stream.Stream<Recorded, never, FileSystem.FileSystem | Path.Path>;
} = dual(2, (root: string, since: number): Stream.Stream<Recorded, never, FileSystem.FileSystem | Path.Path> =>
  Stream.unwrap(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const seen = new Set<string>();
    const discover = Effect.gen(function* () {
      const found: { readonly bundle: string; readonly file: string }[] = [];
      for (const bundle of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
        for (const name of yield* fs.readDirectory(path.join(root, bundle)).pipe(Effect.orElseSucceed(() => []))) {
          const file = path.join(root, bundle, name);
          if (!String.endsWith(name, ".ndjson") || seen.has(file)) continue;
          const info = yield* fs.stat(file).pipe(Effect.option);
          if (Option.isNone(info) || !writtenSince(info.value.mtime, since)) continue;
          seen.add(file);
          found.push({ bundle, file });
        }
      }
      return found;
    });
    return Stream.fromEffectSchedule(discover, Schedule.spaced("250 millis")).pipe(
      Stream.flattenIterable,
      Stream.flatMap(({ bundle, file }) => Stream.map(lines(file), (line) => ({ bundle, file, line })), { concurrency: "unbounded" }),
    );
  })));
