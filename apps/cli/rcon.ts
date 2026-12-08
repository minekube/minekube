import { Effect, Schema, String } from "effect";
import { dual } from "effect/Function";

export class RconFailed extends Schema.TaggedError<RconFailed, { readonly brand: unique symbol }>()("RconFailed", { message: Schema.String }) {}

export interface RconTarget {
  readonly host: string;
  readonly port: number;
  readonly password: string;
}

const Auth = 3;
const Exec = 2;

/** The length field of a packet: what follows it, 10 bytes without a body, 4110 with the longest one. */
const minLength = 10;
const maxLength = 4110;

const encode = (id: number, type: number, body: string) => {
  const payload = Buffer.from(body, "utf8");
  const packet = Buffer.alloc(14 + payload.length);
  packet.writeInt32LE(10 + payload.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  payload.copy(packet, 12);
  return packet;
};

/** Runs one console command over the server's RCON port and returns what it printed. */
export const rcon: {
  (command: string): (target: RconTarget) => Effect.Effect<string, RconFailed>;
  (target: RconTarget, command: string): Effect.Effect<string, RconFailed>;
} = dual(2, (target: RconTarget, command: string): Effect.Effect<string, RconFailed> =>
  Effect.callback<string, RconFailed>((resume) => {
    let buffer = Buffer.alloc(0);
    let done = false;
    let socket: { end(): void } | undefined;
    const finish = (result: Effect.Effect<string, RconFailed>) => {
      if (done) return;
      done = true;
      socket?.end();
      resume(result);
    };
    Bun.connect({
      hostname: target.host,
      port: target.port,
      socket: {
        open: (s) => {
          socket = s;
          s.write(encode(1, Auth, target.password));
        },
        data: (s, chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.length >= 4) {
            const length = buffer.readInt32LE(0);
            // An id, a type, a body of at most 4096 bytes and two NULs: anything else is no RCON server talking.
            if (length < minLength || length > maxLength) {
              return finish(Effect.fail(RconFailed.make({ message: `RCON at ${target.host}:${target.port} sent a packet of ${length} bytes, not ${minLength} to ${maxLength}` })));
            }
            if (buffer.length < 4 + length) break;
            const id = buffer.readInt32LE(4);
            const type = buffer.readInt32LE(8);
            const body = buffer.subarray(12, 4 + length - 2).toString("utf8");
            buffer = buffer.subarray(4 + length);
            if (id === -1) return finish(Effect.fail(RconFailed.make({ message: "RCON authentication failed" })));
            if (id === 1 && type === Exec) s.write(encode(2, Exec, command));
            if (id === 2) return finish(Effect.succeed(String.trimEnd(body)));
          }
        },
        error: (_s, error) => finish(Effect.fail(RconFailed.make({ message: `${error}` }))),
        close: () => finish(Effect.fail(RconFailed.make({ message: "RCON connection closed" }))),
      },
    }).catch((error) => finish(Effect.fail(RconFailed.make({ message: `${error}` }))));
    return Effect.sync(() => {
      done = true;
      socket?.end();
    });
  }));
