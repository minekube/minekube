import { Data, Effect } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/**
 * Reads single files out of a ZIP (a JAR) on a server, without downloading the whole archive: the
 * central directory first, then only the byte ranges of the wanted entries, merged where they lie
 * close together. Needs a server that answers `Range` requests, as Mojang's does.
 */

export class ZipError extends Data.TaggedError("ZipError")<{ readonly message: string }> {}

export interface Entry {
  readonly name: string;
  /** 0 stored, 8 deflated. */
  readonly method: number;
  readonly compressedSize: number;
  /** Where its local header starts. */
  readonly offset: number;
}

export interface Archive {
  readonly url: string;
  readonly size: number;
  readonly entries: ReadonlyMap<string, Entry>;
}

/**
 * Keeps a request "simple" for CORS: a GET with at most a single `Range`. Effect's client adds the
 * `b3` and `traceparent` tracing headers by default, which make a browser ask the server first
 * (a preflight), and Mojang's servers refuse that.
 */
export const simple = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false);

/** Entries closer than this are fetched in one range: fewer requests for a few wasted bytes. */
const mergeGap = 64 * 1024;
/** Room for a local header's extra field, which can differ from the central directory's. */
const extraRoom = 512;

const bytes = Effect.fn("Zip.bytes")(function* (url: string, start: number, end: number) {
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const response = yield* http.execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("Range", `bytes=${start}-${end - 1}`))).pipe(simple);
  const body = new Uint8Array(yield* response.arrayBuffer);
  // A server that ignores Range sends the whole file with 200.
  return response.status === 206 ? body : body.subarray(start, end);
});

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const decoder = new TextDecoder();

/** Opens the archive at `url` (`size` bytes) by reading its central directory. */
export const open = Effect.fn("Zip.open")(function* (url: string, size: number) {
  const tailStart = Math.max(0, size - 65_557);
  const tail = yield* bytes(url, tailStart, size);
  const tailView = view(tail);
  let end = tail.length - 22;
  while (end >= 0 && tailView.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) return yield* new ZipError({ message: `no end of central directory in ${url}` });
  const count = tailView.getUint16(end + 10, true);
  const directorySize = tailView.getUint32(end + 12, true);
  const directoryOffset = tailView.getUint32(end + 16, true);
  if (count === 0xffff || directoryOffset === 0xffffffff) return yield* new ZipError({ message: `${url} is a ZIP64 archive` });
  const directory = directoryOffset >= tailStart
    ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
    : yield* bytes(url, directoryOffset, directoryOffset + directorySize);
  const directoryView = view(directory);
  const entries = new Map<string, Entry>();
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (directoryView.getUint32(at, true) !== 0x02014b50) return yield* new ZipError({ message: `broken central directory in ${url}` });
    const nameLength = directoryView.getUint16(at + 28, true);
    const name = decoder.decode(directory.subarray(at + 46, at + 46 + nameLength));
    entries.set(name, {
      name,
      method: directoryView.getUint16(at + 10, true),
      compressedSize: directoryView.getUint32(at + 20, true),
      offset: directoryView.getUint32(at + 42, true),
    });
    at += 46 + nameLength + directoryView.getUint16(at + 30, true) + directoryView.getUint16(at + 32, true);
  }
  return { url, size, entries } satisfies Archive;
});

const inflate = (data: Uint8Array) =>
  Effect.promise(async () =>
    new Uint8Array(await new Response(new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer())
  );

/** The contents of `names` (missing names are skipped), fetched in as few ranges as the layout allows. */
export const read = Effect.fn("Zip.read")(function* (archive: Archive, names: Iterable<string>) {
  const wanted = [...names].flatMap((name) => {
    const entry = archive.entries.get(name);
    return entry === undefined ? [] : [entry];
  }).sort((a, b) => a.offset - b.offset);
  const spanEnd = (entry: Entry) => Math.min(archive.size, entry.offset + 30 + entry.name.length * 4 + extraRoom + entry.compressedSize);
  const ranges: Array<{ start: number; end: number; entries: Array<Entry> }> = [];
  for (const entry of wanted) {
    const last = ranges.at(-1);
    if (last !== undefined && entry.offset - last.end < mergeGap) {
      last.end = Math.max(last.end, spanEnd(entry));
      last.entries.push(entry);
    } else {
      ranges.push({ start: entry.offset, end: spanEnd(entry), entries: [entry] });
    }
  }
  const files = new Map<string, Uint8Array>();
  yield* Effect.forEach(ranges, (range) =>
    Effect.gen(function* () {
      const data = yield* bytes(archive.url, range.start, range.end);
      const dataView = view(data);
      for (const entry of range.entries) {
        let at = entry.offset - range.start;
        let source = data;
        let sourceView = dataView;
        const headerEnd = () => at + 30 + sourceView.getUint16(at + 26, true) + sourceView.getUint16(at + 28, true);
        // An extra field larger than the room we left: read this entry on its own.
        if (headerEnd() + entry.compressedSize > source.length) {
          source = yield* bytes(archive.url, entry.offset, entry.offset + 30 + 65_535 * 2 + entry.compressedSize);
          sourceView = view(source);
          at = 0;
        }
        if (sourceView.getUint32(at, true) !== 0x04034b50) return yield* new ZipError({ message: `no local header for ${entry.name}` });
        const compressed = source.subarray(headerEnd(), headerEnd() + entry.compressedSize);
        if (entry.method === 0) files.set(entry.name, compressed);
        else if (entry.method === 8) files.set(entry.name, yield* inflate(compressed));
        else return yield* new ZipError({ message: `${entry.name} uses compression method ${entry.method}` });
      }
    }), { concurrency: 4 });
  return files;
});
