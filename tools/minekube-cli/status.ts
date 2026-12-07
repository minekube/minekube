import { Array, Deferred, Effect, Schema } from "effect";

export class StatusFailed extends Schema.TaggedError<StatusFailed, { readonly brand: unique symbol }>()("StatusFailed", { message: Schema.String }) {}

const varint = (value: number): number[] => {
  const bytes: number[] = [];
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
    const byte = bytes[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 };
  }
  return undefined;
};

const frame = (body: number[]) => [...varint(body.length), ...body];

const Status = Schema.fromJsonString(Schema.Struct({
  description: Schema.Unknown,
  players: Schema.optionalKey(Schema.Struct({ online: Schema.Int, max: Schema.Int })),
}));

/** Plain text of a chat component as the status response carries it. */
const plain = (component: unknown): string => {
  if (typeof component === "string") return component;
  if (typeof component !== "object" || component === null) return "";
  const text = "text" in component ? component.text : undefined;
  const extra = "extra" in component ? component.extra : undefined;
  return (typeof text === "string" ? text : "") + (Array.isArray(extra) ? Array.join(Array.map(extra, plain), "") : "");
};

/** What a server's status says: its MOTD as plain text, and its players. */
export interface ServerStatus {
  readonly motd: string;
  readonly players: number;
  readonly maxPlayers: number;
}

/** Asks the server for its status, as the multiplayer screen does. */
export const status = Effect.fn("status")(function* (host: string, port: number) {
    const result = yield* Deferred.make<ServerStatus, StatusFailed>();
    const fail = (message: string) => {
      Deferred.doneUnsafe(result, Effect.fail(StatusFailed.make({ message })));
    };
    let buffer = new Uint8Array(0);
    const hostBytes = [...new TextEncoder().encode(host)];
    const handshake = frame([0x00, ...varint(-1), ...varint(hostBytes.length), ...hostBytes, port >> 8, port & 0xff, 0x01]);
    const socket = yield* Effect.tryPromise({
      try: () =>
        Bun.connect({
          hostname: host,
          port,
          socket: {
            open: (s) => {
              s.write(new Uint8Array([...handshake, ...frame([0x00])]));
            },
            data: (_s, chunk) => {
              const joined = new Uint8Array(buffer.length + chunk.length);
              joined.set(buffer);
              joined.set(chunk, buffer.length);
              buffer = joined;
              const length = readVarint(buffer, 0);
              if (length === undefined || buffer.length < length.next + length.value) return;
              const id = readVarint(buffer, length.next);
              const size = id === undefined ? undefined : readVarint(buffer, id.next);
              if (size === undefined) return;
              const json = new TextDecoder().decode(buffer.subarray(size.next, size.next + size.value));
              Deferred.doneUnsafe(result, Schema.decodeEffect(Status)(json).pipe(Effect.mapBoth({
                onSuccess: ({ description, players }) => ({ motd: plain(description), players: players?.online ?? 0, maxPlayers: players?.max ?? 0 }),
                onFailure: (error) => StatusFailed.make({ message: String(error) }),
              })));
            },
            error: (_s, error) => fail(String(error)),
            close: () => fail("status connection closed"),
          },
        }),
      catch: (error) => StatusFailed.make({ message: String(error) }),
    });
    return yield* Deferred.await(result).pipe(Effect.ensuring(Effect.sync(() => socket.end())));
});

/** Asks the server for its status, as the multiplayer screen does, and returns the MOTD as plain text. */
export const motd = Effect.fn("motd")(function* (host: string, port: number) {
  const answered = yield* status(host, port);
  return answered.motd;
});
