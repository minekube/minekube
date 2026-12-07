/**
 * RCON, as `mk server exec` and `mk dev`'s console speak it, against a fake server on loopback: an answer, a wrong
 * password, and packets no RCON server sends, which end the command with a reason instead of a hang or a crash.
 */
import { BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, type Layer, Option, Path, type Scope } from "effect";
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
  test("sends to the dev server's RCON as its server.properties has it, the answer without Paper's colors", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* fakeServer({ password: "pw", answer: (command, id) => packet({ id, type: 0, body: `§6There are §c0§6 of a max of §c20§6 players online: (${command})` }) });
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "console-" });
      yield* fs.writeFileString(path.join(directory, "server.properties"), `enable-rcon=true\nrcon.port=${server.port}\nrcon.password=pw\nserver-ip=127.0.0.1\n`);
      const send = consoleSend({ servers: { server: directory }, current: () => Option.none() });
      const answer = yield* send("server", "list");
      expect(answer).toBe("There are 0 of a max of 20 players online: (list)");
    })), 20_000);

  test("says why a console is not here: an instance of another network, or one without RCON", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "console-home-" });
      const session = (network: string) => Option.some({ _tag: "Session" as const, project: "game", root: "/game", bundles: [], network, instances: ["main"], servers: [] });
      const remote = yield* Effect.flip(consoleSend({ servers: { server: home }, current: () => session("prod") })("main", "list"));
      expect(remote).toBe("main runs in prod, not on this machine: its console is not here");
      const missing = yield* Effect.flip(consoleSend({ servers: { server: home }, current: () => session("dev") })("main", "list").pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home.
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home }))),
      ));
      expect(missing).toStartWith("main has no console: ");
    })), 20_000);
});
