// What the runtime promises every game, checked on the running dev server (`mk server`), or on the Paper
// server in the directory `MINEKUBE_SERVER` names, such as a dev network's lobby (`.dev/network/lobby`).
// Run with `bun run test:e2e` from the repo root. No game feature is tested here.
import { BunServices } from "@effect/platform-bun";
import { buildGame, defaultServer, installGame } from "@minekube/cli/dev";
import { rcon } from "@minekube/cli/rcon";
import { readProperties } from "@minekube/cli/server";
import { motd } from "@minekube/cli/status";
import { describe, expect, test } from "bun:test";
import { Data, Effect, FileSystem, Path, Schedule } from "effect";

class Unexpected extends Data.TaggedError("Unexpected")<{ readonly message: string }> {}

const id = "runtime-probe";

/** The dev server, its RCON access, and the probe game, built once for all tests. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const server = process.env.MINEKUBE_SERVER ? (yield* Path.Path).resolve(process.env.MINEKUBE_SERVER) : yield* defaultServer;
  const properties = yield* readProperties(server);
  const target = { host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" };
  const probe = yield* buildGame(`${import.meta.dir}/probe`);
  return { server, port: Number(properties.get("server-port")), motd: properties.get("motd") ?? "", target, probe, next: `${probe}\n// next revision\n` };
})));

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const revision = (bundle: string) => new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 8);
const expected = (bundle: string) =>
  `probe ${revision(bundle)} primary=true dust=1.4 sound=minecraft:entity.player.levelup same checked=FileAlreadyExistsException unchecked=defect closed=true async=Server thread supplied=Server thread then=Server thread`;
const install = (bundle: string) => Effect.flatMap(setup, ({ server }) => installGame(server, id, bundle));
const log = Effect.flatMap(setup, ({ server }) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${server}/logs/latest.log`)));
/** The server's MOTD, which the probe sets from an event Paper fires off the server thread. */
const status = Effect.flatMap(setup, ({ port }) => motd("127.0.0.1", port));

/** Sends `command` to the probe over RCON until its reply satisfies `accept`, for up to five seconds. */
const send = (command: string, accept: (reply: string) => boolean = () => true) =>
  Effect.flatMap(setup, ({ target }) => rcon(target, command)).pipe(
    Effect.filterOrFail(accept, (reply) => new Unexpected({ message: `unexpected reply: ${JSON.stringify(reply)}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );
const ask = (accept: (reply: string) => boolean) => send("probe", accept);

/** Waits until the log, past `offset`, contains `text`, for up to five seconds. */
const logged = (offset: number, text: string) =>
  log.pipe(
    Effect.filterOrFail((current) => current.slice(offset).includes(text), () => new Unexpected({ message: `not logged: ${text}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

describe("Paper runtime", () => {
  test("installs a game without a restart, converts JS numbers to float, maps registry values to keys, types Java exceptions and resources, and runs JS functions Paper calls from other threads on the server thread", () =>
    run(Effect.gen(function* () {
      const { probe } = yield* setup;
      yield* install(probe);
      expect(yield* ask((reply) => reply.includes(revision(probe)))).toBe(expected(probe));
    })));

  test("a new revision replaces the old one and releases its listeners", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      yield* install(next);
      expect(yield* ask((reply) => reply.includes(revision(next)))).toBe(expected(next));
    })));

  test("the same bundle written again is not reloaded", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = (yield* log).length;
      yield* install(next);
      yield* Effect.sleep("2 seconds"); // several sync passes
      expect((yield* log).slice(before)).not.toContain(`Reloaded ${id}`);
      expect(yield* ask(() => true)).toBe(expected(next));
    })));

  test("a bundle that fails to load is rejected and the running revision stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = (yield* log).length;
      yield* install("throw new Error('broken on purpose');");
      yield* logged(before, `${id}: bundle rejected`);
      expect(yield* ask(() => true)).toBe(expected(next));
    })));

  test("events Paper fires on another thread reach the game on the server thread", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      expect(yield* status).toBe(expected(next));
    })));

  test("a WebSocket connects, sends and receives text and binary, and closes, its events on the server thread", () =>
    run(Effect.gen(function* () {
      const echo = Bun.serve({
        port: 0,
        fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("upgrade", { status: 426 })),
        websocket: {
          message: (socket, message) => {
            socket.send(message);
          },
        },
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => echo.stop(true)));
      yield* send(`probe-websocket ws://127.0.0.1:${echo.port}`);
      expect(yield* send("probe-websocket-result", (reply) => reply.includes("close:"))).toBe(
        "websocket=open:Server thread text:ping binary:1,255 close:1000:Server thread",
      );
    }).pipe(Effect.scoped)));

  test("fetch carries a game's HTTP calls through Effect's FetchHttpClient, answered on the server thread", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tokenFile = `${yield* fs.makeTempDirectoryScoped()}/token`;
      yield* fs.writeFileString(tokenFile, "secret-token\n");
      let hangAborted = false;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        routes: {
          "/hello": (request) => Response.json({ player: new URL(request.url).searchParams.get("player") }),
          "/echo": (request) =>
            runPromise(Effect.gen(function* () {
              const body = (yield* Effect.promise(() => request.json())) as { readonly player: string };
              return Response.json({ player: body.player, authorization: request.headers.get("authorization") });
            })),
          "/v1/logins": (request) =>
            runPromise(Effect.gen(function* () {
              const body = (yield* Effect.promise(() => request.json())) as { readonly player: string };
              return Response.json({ code: `code-for-${body.player}` });
            })),
          "/form": (request) =>
            runPromise(Effect.gen(function* () {
              const form = yield* Effect.promise(() => request.formData());
              return Response.json({ player: form.get("player"), note: form.get("note") });
            })),
          // Never answers: the probe gives up, and its abort must close the connection.
          "/hang": (request) =>
            new Promise<Response>((resolve) =>
              request.signal.addEventListener("abort", () => {
                hangAborted = true;
                resolve(new Response(null, { status: 499 }));
              })),
        },
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => api.stop(true)));
      yield* send(`probe-fetch http://127.0.0.1:${api.port} ${tokenFile}`);
      expect(yield* send("probe-fetch-result", (reply) => reply !== "fetch=none")).toBe(
        'fetch=get:Alex:Server thread post:Sam:Bearer secret-token:Server thread api:code-for-Alex:Server thread form:Sam:"two\\r\\nlines" hang:abandoned',
      );
      yield* Effect.sync(() => hangAborted).pipe(
        Effect.filterOrFail((aborted) => aborted, () => new Unexpected({ message: "the abandoned request still held its connection" })),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
      );
    }).pipe(Effect.scoped)));

  test("a slow call is reported with the usual time of its kind, not as warming up", () =>
    run(Effect.gen(function* () {
      const before = (yield* log).length;
      yield* send("probe-slow");
      const after = yield* logged(before, `[${id}] scheduled task took`);
      const line = after.slice(before).split("\n").find((line) => line.includes(`[${id}] scheduled task took`)) ?? "";
      expect(line).toMatch(/took \d+\.\d ms on the main thread \(usually (under 0\.1|\d+\.\d) ms/);
      expect(line).not.toContain("first call");
    })));

  test("a defect in a Command is reported and restarts the game instead of ending it", () =>
    run(Effect.gen(function* () {
      yield* send("probe-ask");
      yield* send("probe-ask");
      expect(yield* send("probe-mounted", (reply) => reply === "mounted=2")).toBe("mounted=2");
      const before = (yield* log).length;
      yield* send("probe-crash");
      yield* logged(before, "InvalidPathException");
      yield* send("probe-ask");
      // The game runs again, from its init: one ask since the restart.
      expect(yield* send("probe-mounted", (reply) => reply === "mounted=1")).toBe("mounted=1");
    })));

  test("a game that keeps failing stays off instead of restarting in a loop", () =>
    run(Effect.gen(function* () {
      const before = (yield* log).length;
      for (let crash = 0; crash < 3; crash++) yield* send("probe-crash"); // four failures within a minute
      yield* logged(before, "stays off until its next revision");
      yield* send("probe-ask");
      yield* send("probe-ask");
      // No game answers the asks: the last count stands.
      expect(yield* send("probe-mounted")).toBe("mounted=1");
    })));

  test("deleting the bundle uninstalls the game and its listeners", () =>
    run(Effect.gen(function* () {
      const { server, motd } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${server}/plugins/MinekubeGames/games/${id}.js`);
      expect(yield* ask((reply) => !reply.startsWith("probe"))).not.toContain("probe ");
      expect(yield* status).toBe(motd);
    })));
});
