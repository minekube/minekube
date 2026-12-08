/**
 * How `Recording` writes its file, apart from the JVM so it is tested in Bun: whole lines only, a stop and a
 * retry when a write fails, and every entry it cannot keep reported when it lets it go.
 */
import { Array, Effect } from "effect";

/** The recording's file, as the platform writes it. Every call may fail, as on a full disk. */
export interface Sink<E> {
  /** Starts the file with `Hello`, in place of anything there; the bytes it holds then. */
  readonly create: Effect.Effect<number, E>;
  /** Appends whole lines; the bytes the file holds then. A failure may leave some of them written. */
  readonly append: (lines: string) => Effect.Effect<number, E>;
  /** Cuts the file back to `size` bytes, which needs no free space. */
  readonly truncate: (size: number) => Effect.Effect<void, E>;
}

export interface Options<E> {
  /** Where the lines go. */
  readonly sink: Sink<E>;
  /** Flushes a stopped recording skips before it tries again. */
  readonly retryTicks: number;
  /** Characters of entries a stopped recording holds; past that it lets the oldest half go. */
  readonly held: number;
  /** Tells the developer, in chat and the log. */
  readonly report: (message: string) => void;
}

export interface Writer {
  /** Takes an encoded entry, for the next flush. */
  readonly add: (line: string) => void;
  /** Writes what it took; while stopped, only every `retryTicks` flushes. Once a tick. */
  readonly flush: Effect.Effect<void>;
  /** The last flush, when the bundle stops, whenever it tried before; reports what it could not write. */
  readonly close: Effect.Effect<void>;
}

/**
 * Writes lines to the sink in chunks. The file always ends in a whole line: a failed append is cut back to the
 * bytes written before it (`truncate`), at once and again before the next write, and the chunk is written
 * whole once a write works. A recording that cannot write stops and reports why, holds what is logged
 * meanwhile, and once it writes again adds it to the same file and reports that it resumed.
 */
export const writer = <E extends { toString(): string }>({ sink, retryTicks, held, report }: Options<E>): Writer => {
  /** Bytes of whole lines the file holds; `undefined` until it is created. */
  let size: number | undefined;
  /** Whether a failed append may have left bytes past `size`. */
  let torn = false;
  /** Lines taken for a write that failed, and how many entries they are. */
  let unfinished: { readonly text: string; readonly entries: number } | undefined;
  let pending: string[] = [];
  let pendingLength = 0;
  let stopped = false;
  let wait = 0;

  /** Cuts the file back to its whole lines, if a failed append may have left more. */
  const cut = Effect.suspend(() =>
    size === undefined || !torn ? Effect.void : Effect.andThen(sink.truncate(size), Effect.sync(() => {
      torn = false;
    }))
  );

  /** Writes the unfinished lines, else the pending ones, as one chunk. */
  const writeChunk = Effect.gen(function* () {
    if (size === undefined) size = yield* sink.create;
    yield* cut;
    if (unfinished === undefined) {
      if (pending.length === 0) return;
      unfinished = { text: Array.join(pending, "\n") + "\n", entries: pending.length };
      pending = [];
      pendingLength = 0;
    }
    torn = true;
    size = yield* sink.append(unfinished.text);
    torn = false;
    unfinished = undefined;
  });

  const flush = Effect.suspend(() => {
    if (stopped && --wait > 0) return Effect.void;
    return Effect.gen(function* () {
      yield* writeChunk;
      if (!stopped) return;
      stopped = false;
      report("recording resumed");
      // What was logged while it was stopped.
      yield* writeChunk;
    }).pipe(Effect.catch((error) =>
      Effect.gen(function* () {
        if (!stopped) report(`recording stopped: ${error.toString()}; it resumes once it can write again`);
        stopped = true;
        wait = retryTicks;
        // At once, so the file ends in whole lines even if no write works again; it tries again before the next write.
        yield* Effect.ignore(cut);
      })
    ));
  });

  return {
    add: (line) => {
      pending.push(line);
      pendingLength += line.length;
      if (!stopped || pendingLength <= held) return;
      const dropped = pending.splice(0, Math.ceil(pending.length / 2));
      pendingLength -= Array.reduce(dropped, 0, (sum, gone) => sum + gone.length);
      report(`recording lost its ${dropped.length} oldest unwritten entries: it holds ${held} characters at most while it cannot write`);
    },
    flush,
    close: Effect.suspend(() => {
      wait = 0;
      return flush;
    }).pipe(Effect.andThen(Effect.sync(() => {
      const unwritten = pending.length + (unfinished?.entries ?? 0);
      if (stopped && unwritten > 0) report(`recording ended without its last ${unwritten} entries, which it could not write`);
    }))),
  };
};
