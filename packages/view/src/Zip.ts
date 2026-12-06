import { Effect, Schema } from "effect";
import { HttpClient } from "effect/http";

/** Reads single files out of a ZIP (a JAR) held in memory: the central directory, then each wanted entry. */

export class ZipError extends Schema.TaggedError<ZipError, { readonly brand: unique symbol }>()("ZipError", { message: Schema.String }) {}

export interface Entry {
  readonly name: string;
  /** 0 stored, 8 deflated. */
  readonly method: number;
  readonly compressedSize: number;
  /** Where its local header starts. */
  readonly offset: number;
}

export interface Archive {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly entries: ReadonlyMap<string, Entry>;
}

/**
 * Keeps a request "simple" for CORS: a plain GET. Effect's client adds the `b3` and `traceparent`
 * tracing headers by default, which make a browser ask the server first (a preflight), and
 * Mojang's servers refuse that.
 */
export const simple = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false);

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const decoder = new TextDecoder();

/** Opens the archive in `bytes` by reading its central directory. */
export const open = Effect.fn("Zip.open")(function* (bytes: Uint8Array<ArrayBuffer>) {
  const all = view(bytes);
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65_557) && all.getUint32(end, true) !== 0x06054b50) end--;
  if (end < Math.max(0, bytes.length - 65_557)) return yield* ZipError.make({ message: "no end of central directory" });
  const count = all.getUint16(end + 10, true);
  const directoryOffset = all.getUint32(end + 16, true);
  if (count === 0xffff || directoryOffset === 0xffffffff) return yield* ZipError.make({ message: "a ZIP64 archive" });
  const entries = new Map<string, Entry>();
  let at = directoryOffset;
  for (let index = 0; index < count; index++) {
    if (all.getUint32(at, true) !== 0x02014b50) return yield* ZipError.make({ message: "broken central directory" });
    const nameLength = all.getUint16(at + 28, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    entries.set(name, {
      name,
      method: all.getUint16(at + 10, true),
      compressedSize: all.getUint32(at + 20, true),
      offset: all.getUint32(at + 42, true),
    });
    at += 46 + nameLength + all.getUint16(at + 30, true) + all.getUint16(at + 32, true);
  }
  return { bytes, entries } satisfies Archive;
});

const inflate = (data: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer(),
    catch: () => ZipError.make({ message: "a deflated entry does not inflate" }),
  }).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

/** The contents of `names`; missing names are skipped. */
export const read = Effect.fn("Zip.read")(function* (archive: Archive, names: Iterable<string>) {
  const all = view(archive.bytes);
  const files = new Map<string, Uint8Array>();
  yield* Effect.forEach(names, (name) =>
    Effect.gen(function* () {
      const entry = archive.entries.get(name);
      if (entry === undefined) return;
      const at = entry.offset;
      if (all.getUint32(at, true) !== 0x04034b50) return yield* ZipError.make({ message: `no local header for ${entry.name}` });
      const start = at + 30 + all.getUint16(at + 26, true) + all.getUint16(at + 28, true);
      const compressed = archive.bytes.subarray(start, start + entry.compressedSize);
      if (entry.method === 0) files.set(entry.name, compressed);
      else if (entry.method === 8) {
        const inflated = yield* inflate(compressed);
        files.set(entry.name, inflated);
      }
      else return yield* ZipError.make({ message: `${entry.name} uses compression method ${entry.method}` });
    }), { concurrency: 16, discard: true });
  return files;
});
