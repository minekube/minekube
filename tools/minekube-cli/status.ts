import { Data, Effect, Schema } from "effect";

export class StatusFailed extends Data.TaggedError("StatusFailed")<{ readonly message: string }> {}

const varint = (value: number): Array<number> => {
  const bytes: Array<number> = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest !== 0);
  return bytes;
};

const readVarint = (bytes: Uint8Array, offset: number): { value: number; next: number } | undefined => {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= bytes.length) return undefined;
    const byte = bytes[offset + i]!;
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 };
  }
  return undefined;
};

const frame = (body: Array<number>) => [...varint(body.length), ...body];

const Status = Schema.fromJsonString(Schema.Struct({ description: Schema.Unknown }));

/** Plain text of a chat component as the status response carries it. */
const plain = (component: unknown): string => {
  if (typeof component === "string") return component;
  if (typeof component !== "object" || component === null) return "";
  const { text, extra } = component as { text?: unknown; extra?: unknown };
  return (typeof text === "string" ? text : "") + (Array.isArray(extra) ? extra.map(plain).join("") : "");
};

/** Asks the server for its status, as the multiplayer screen does, and returns the MOTD as plain text. */
export const motd = (host: string, port: number): Effect.Effect<string, StatusFailed> =>
  Effect.callback<string, StatusFailed>((resume) => {
    let buffer = new Uint8Array(0);
    let done = false;
    let socket: { end(): void } | undefined;
    const finish = (result: Effect.Effect<string, StatusFailed>) => {
      if (done) return;
      done = true;
      socket?.end();
      resume(result);
    };
    const hostBytes = [...new TextEncoder().encode(host)];
    const handshake = frame([0x00, ...varint(-1), ...varint(hostBytes.length), ...hostBytes, port >> 8, port & 0xff, 0x01]);
    Bun.connect({
      hostname: host,
      port,
      socket: {
        open: (s) => {
          socket = s;
          s.write(new Uint8Array([...handshake, ...frame([0x00])]));
        },
        data: (_s, chunk) => {
          const joined = new Uint8Array(buffer.length + chunk.length);
          joined.set(buffer);
          joined.set(chunk, buffer.length);
          buffer = joined;
          const length = readVarint(buffer, 0);
          if (length === undefined || buffer.length < length.next + length.value) return;
          const id = readVarint(buffer, length.next)!;
          const size = readVarint(buffer, id.next)!;
          const json = new TextDecoder().decode(buffer.subarray(size.next, size.next + size.value));
          finish(Schema.decodeUnknownEffect(Status)(json).pipe(
            Effect.map(({ description }) => plain(description)),
            Effect.mapError((error) => new StatusFailed({ message: String(error) })),
          ));
        },
        error: (_s, error) => finish(Effect.fail(new StatusFailed({ message: String(error) }))),
        close: () => finish(Effect.fail(new StatusFailed({ message: "status connection closed" }))),
      },
    }).catch((error) => finish(Effect.fail(new StatusFailed({ message: String(error) }))));
    return Effect.sync(() => {
      done = true;
      socket?.end();
    });
  });
