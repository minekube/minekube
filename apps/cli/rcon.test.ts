/**
 * RCON, as `mk server exec` and `mk dev`'s console speak it, against a fake server on loopback: an answer, a wrong
 * password, and packets no RCON server sends, which end the command with a reason instead of a hang or a crash.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, type Layer, Path, type Scope } from "effect";
import { consoleSend } from "./dev.ts";
import { rcon } from "./rcon.ts";

/** A packet as an RCON server sends it, its length field `length` unless given. */
const packet = ({ id, type, body, length }: { readonly id: number; readonly type: number; readonly body: string; readonly length?: number }) => {
  const payload = Buffer.from(body, "utf8");
  const out = Buffer.alloc(14 + payload.length);
  out.writeInt32LE(length ?? 10 + payload.length, 0);
  out.writeInt32LE(id, 4);
  out.writeInt32LE(type, 8);
  payload.copy(out, 12);
  return out;
};

/**
 * A fake RCON server on loopback, for the scope: it takes the password `password` and answers each command with what
 * `answer` gives for it, whole packets as a server sends them.
 */
const fakeServer = ({ password, answer }: { readonly password: string; readonly answer: (command: string, id: number) => Buffer }) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data: (socket, chunk) => {
            const id = chunk.readInt32LE(4);
            const type = chunk.readInt32LE(8);
            const body = chunk.subarray(12, chunk.length - 2).toString("utf8");
            if (type === 3) socket.write(packet({ id: body === password ? id : -1, type: 2, body: "" }));
            else socket.write(answer(body, id));
          },
        },
      })
    ),
    (server) => Effect.sync(() => server.stop(true)),
  );

// oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point.
const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof BunServices.layer>>) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));

describe("rcon", () => {
  test("answers what the server printed, and says when the password is wrong", () =>
    run(Effect.gen(function* () {
      const server = yield* fakeServer({ password: "secret", answer: (command, id) => packet({ id, type: 0, body: `ran ${command}\n` }) });
      const target = { host: "127.0.0.1", port: server.port };
      const answer = yield* rcon({ ...target, password: "secret" }, "list");
      expect(answer).toBe("ran list");
      const refused = yield* Effect.flip(rcon({ ...target, password: "wrong" }, "list"));
      expect(refused.message).toBe("RCON authentication failed");
    })), 20_000);

  test("ends with a reason at a length field no RCON packet has: negative, too short, or longer than any", () =>
    run(Effect.gen(function* () {
      for (const length of [-4, 0, 9, 4111, 1 << 30]) {
        const server = yield* fakeServer({ password: "secret", answer: (_command, id) => packet({ id, type: 0, body: "x", length }) });
        const failed = yield* Effect.flip(rcon({ host: "127.0.0.1", port: server.port, password: "secret" }, "list").pipe(Effect.timeout("5 seconds")));
        expect(failed.message).toBe(`RCON at 127.0.0.1:${server.port} sent a packet of ${length} bytes, not 10 to 4110`);
      }
    })), 30_000);
});

describe("mk dev's console", () => {
  /** `home` as the Minekube home of the test, for what the console reads of it. */
  const inHome = (home: string) => Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home })));

  test("sends to the RCON the process host gave a server of the stack, the answer without Paper's colors", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* fakeServer({ password: "pw", answer: (command, id) => packet({ id, type: 0, body: `§6There are §c0§6 of a max of §c20§6 players online: (${command})` }) });
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "console-home-" });
      const instance = path.join(home, "instances", "play", "lobby");
      yield* fs.makeDirectory(instance, { recursive: true });
      yield* fs.writeFileString(path.join(instance, "rcon.json"), `{ "port": ${server.port}, "password": "pw" }\n`);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home.
      const answer = yield* consoleSend("play/lobby", "list").pipe(inHome(home));
      expect(answer).toBe("There are 0 of a max of 20 players online: (list)");
    })), 20_000);

  test("says why a console is not here: a server without RCON, as a Minestom server is", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "console-home-" });
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home.
      const missing = yield* Effect.flip(consoleSend("play/lobby", "list").pipe(inHome(home)));
      expect(missing).toStartWith("play/lobby has no console: ");
    })), 20_000);
});
