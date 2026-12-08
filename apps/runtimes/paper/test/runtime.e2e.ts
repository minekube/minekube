// What the runtime promises every game, checked on the running dev server (`mk server`), or on the Paper
// server in the directory `MINEKUBE_SERVER` names, such as a dev network's lobby (`.dev/network/lobby`).
// Run with `bun run test:e2e` from the repo root. No game feature is tested here.
import { BunServices } from "@effect/platform-bun";
import { defaultServer, installGame } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { rcon } from "@minekube/cli/rcon";
import { instanceId } from "@minekube/cli/minekube-api";
import { readProperties } from "@minekube/cli/server";
import { profilerPromises } from "@minekube/cli/profiler-e2e";
import { motd } from "@minekube/cli/status";
import { describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import { Array, Config, Effect, FileSystem, Option, Path, Record, Schedule, Schema, String } from "effect";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";

class Unexpected extends Schema.TaggedError<Unexpected, { readonly brand: unique symbol }>()("Unexpected", { message: Schema.String }) {}

/** A string as a JavaScript string literal, for messages. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const id = "runtime-probe";

/** What the test reads of a server's `connector.json`: the Minekube API its connector uses, and the token it joins with. */
const ConnectorConfig = Schema.Struct({
  directory: Schema.Struct({ api: Schema.String }),
  join: Schema.optional(Schema.Struct({ token: Schema.String })),
});

/** A line of a recording, as far as the tests read it. */
const RecordedEntry = Schema.Struct({
  seq: Schema.optional(Schema.Int),
  message: Schema.optional(Schema.Struct({ _tag: Schema.String, words: Schema.optional(Schema.Array(Schema.String)) })),
});

/** The dev server, its RCON access, and the probe game, built once for all tests. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const configured = yield* Config.String("MINEKUBE_SERVER").pipe(Config.withDefault(""));
  const path = yield* Path.Path;
  const server = configured === "" ? yield* defaultServer : path.resolve(configured);
  const properties = yield* readProperties(server);
  const target = { host: "127.0.0.1", port: Number(properties.get("rcon.port")), password: properties.get("rcon.password") ?? "" };
  const probe = yield* Vite.bundle({ root: `${import.meta.dir}/probe`, entry: "src/game.ts", prelude: Vite.preludes.paper });
  return { server, port: Number(properties.get("server-port")), motd: properties.get("motd") ?? "", target, probe, next: `${probe}\n// next revision\n` };
})));

/** This machine's address on its network, as another computer there reaches it, if it has one. */
const lanAddress = Array.findFirst(Array.flatten(Array.map(Record.values(networkInterfaces()), (entries) => entries ?? [])), (entry) => entry.family === "IPv4" && !entry.internal);

/** Whether a server answers at `host`:`port`. */
const answers = (host: string, port: number) =>
  Effect.tryPromise({ try: () => Bun.connect({ hostname: host, port, socket: { data: () => undefined } }), catch: () => "refused" }).pipe(
    Effect.timeout("2 seconds"),
    Effect.map((socket) => {
      socket.end();
      return true;
    }),
    Effect.orElseSucceed(() => false),
  );

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
const expected = (bundle: string) =>
  `probe ${revision(bundle)} primary=true dust=1.4 sound=minecraft:entity.player.levelup same checked=FileAlreadyExistsException unchecked=defect closed=true async=Server thread supplied=Server thread then=Server thread`;
const install = (bundle: string) => Effect.flatMap(setup, ({ server }) => installGame(server, id, bundle));
const log = Effect.flatMap(setup, ({ server }) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${server}/logs/latest.log`)));
/** The server's MOTD, which the probe sets from an event Paper fires off the server thread. */
const status = Effect.flatMap(setup, ({ port }) => motd("127.0.0.1", port));

/**
 * Whether the server is a managed instance: its connector joined with the enrollment token its host wrote (`mke_`), not
 * an invite or a token a trust rule covers.
 */
const enrolled = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { server } = yield* setup;
  const plugin = path.join(server, "plugins/Minekube");
  if (!(yield* fs.exists(path.join(plugin, "connector.json")))) return false;
  const { join } = yield* fs.readFileString(path.join(plugin, "connector.json")).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ConnectorConfig))));
  if (join === undefined) return false;
  const token = path.resolve(plugin, join.token);
  if (!(yield* fs.exists(token))) return false;
  const shown = yield* fs.readFileString(token);
  return String.startsWith(shown, "mke_");
});

/** Sends `command` to the probe over RCON until its reply satisfies `accept`, for up to five seconds. */
const send = (command: string, accept: (reply: string) => boolean = () => true) =>
  Effect.flatMap(setup, ({ target }) => rcon(target, command)).pipe(
    Effect.filterOrElse(accept, (reply) =>
      Effect.flatMap(stringLiteral(reply), (quoted) => Effect.fail(Unexpected.make({ message: `unexpected reply: ${quoted}` })))),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );
const ask = (accept: (reply: string) => boolean) => send("probe", accept);

/** Waits until the log, past `offset`, contains `text`, for up to five seconds. */
const logged = (offset: number, text: string) =>
  log.pipe(
    Effect.filterOrFail((current) => String.includes(String.slice(current, offset), text), () => Unexpected.make({ message: `not logged: ${text}` })),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );

describe("Paper runtime", () => {
  test("the private dev server answers on this machine only: nobody else on its network can join it as anyone", () =>
    run(Effect.gen(function* () {
      const { port } = yield* setup;
      const local = yield* answers("127.0.0.1", port);
      expect(local).toBe(true);
      if (Option.isSome(lanAddress)) {
        const lan = yield* answers(lanAddress.value.address, port);
        expect(lan).toBe(false);
      }
    })));

  test("installs a game without a restart, converts JS numbers to float, maps registry values to keys, types Java exceptions and resources, and runs JS functions Paper calls from other threads on the server thread", () =>
    run(Effect.gen(function* () {
      const { probe } = yield* setup;
      yield* install(probe);
      const reply = yield* ask(String.includes(revision(probe)));
      expect(reply).toBe(expected(probe));
      // The first bundle a fresh server loads compiles cold, which takes several seconds on a busy machine.
    })), 30_000);

  test("a new revision replaces the old one and releases its listeners", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      yield* install(next);
      const reply = yield* ask(String.includes(revision(next)));
      expect(reply).toBe(expected(next));
    })));

  test("the same bundle written again is not reloaded", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* Effect.map(log, String.length);
      yield* install(next);
      yield* Effect.sleep("2 seconds"); // several sync passes
      const after = yield* log;
      expect(String.slice(after, before)).not.toContain(`Reloaded ${id}`);
      const reply = yield* ask(() => true);
      expect(reply).toBe(expected(next));
    })));

  test("a bundle that fails to load is rejected and the running revision stays", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const before = yield* Effect.map(log, String.length);
      yield* install("throw new Error('broken on purpose');");
      yield* logged(before, `${id}: bundle rejected`);
      const reply = yield* ask(() => true);
      expect(reply).toBe(expected(next));
    })));

  test("events Paper fires on another thread reach the game on the server thread", () =>
    run(Effect.gen(function* () {
      const { next } = yield* setup;
      const description = yield* status;
      expect(description).toBe(expected(next));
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
      const reply = yield* send("probe-websocket-result", String.includes("close:"));
      expect(reply).toBe(
        "websocket=open:Server thread text:ping binary:1,255 close:1000:Server thread",
      );
    }).pipe(Effect.scoped)));

  test("fetch carries a game's HTTP calls through Effect's FetchHttpClient, answered on the server thread", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const tokenFile = `${directory}/token`;
      yield* fs.writeFileString(tokenFile, "secret-token\n");
      let hangAborted = false;
      const context = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(context);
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
            runPromise(Effect.callback<Response>((resume) => {
              request.signal.addEventListener("abort", () => {
                hangAborted = true;
                resume(Effect.succeed(new Response(null, { status: 499 })));
              });
            })),
        },
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => api.stop(true)));
      yield* send(`probe-fetch http://127.0.0.1:${api.port} ${tokenFile}`);
      const reply = yield* send("probe-fetch-result", (fetched) => fetched !== "fetch=none");
      expect(reply).toBe(
        'fetch=get:Alex:Server thread post:Sam:Bearer secret-token:Server thread api:code-for-Alex:Server thread form:Sam:"two\\r\\nlines" hang:abandoned',
      );
      yield* Effect.sync(() => hangAborted).pipe(
        Effect.filterOrFail((aborted) => aborted, () => Unexpected.make({ message: "the abandoned request still held its connection" })),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
      );
    }).pipe(Effect.scoped)));

  test("a slow call is reported with the usual time of its kind, not as warming up", () =>
    run(Effect.gen(function* () {
      const before = yield* Effect.map(log, String.length);
      yield* send("probe-slow");
      const after = yield* logged(before, `[${id}] scheduled task took`);
      const line = Option.getOrElse(Array.findFirst(String.split(String.slice(after, before), "\n"), String.includes(`[${id}] scheduled task took`)), () => "");
      expect(line).toMatch(/took \d+\.\d ms on the main thread \(usually (under 0\.1|\d+\.\d) ms/);
      expect(line).not.toContain("first call");
    })));

  test("a game's server command runs its message on the server thread, suggests, and is the server's own", () =>
    run(Effect.gen(function* () {
      const told = yield* send("tell-probe hello there");
      expect(told).toBe("");
      const heard = yield* send("probe-heard", String.startsWith("heard=Rcon"));
      expect(heard).toBe("heard=Rcon:hello,there:Server thread");
      const suggested = yield* send("probe-suggested");
      expect(suggested).toBe("suggested=2,words");
      // The game's id is its other name.
      yield* send(`${id}:tell-probe again`);
      const again = yield* send("probe-heard", String.includes(":again:"));
      expect(again).toBe("heard=Rcon:again:Server thread");
    })));

  test("a game's command with a permission is the server's command with that permission, and RCON, which has it, runs it", () =>
    run(Effect.gen(function* () {
      const permission = yield* send("probe-permission", String.startsWith("permission="));
      expect(permission).toBe("permission=minekube.probe.guarded");
      yield* send("guarded-probe now");
      const heard = yield* send("probe-heard", String.includes(":guarded,now:"));
      expect(heard).toBe("heard=Rcon:guarded,now:Server thread");
    })));

  test("a timer Subscription runs only while the game's Model asks for it, on Effect's Schedule", () =>
    run(Effect.gen(function* () {
      const earlier = yield* send("probe-counted", String.startsWith("counted="));
      const before = Number(String.slice(earlier, "counted=".length));
      yield* send("probe-countdown");
      // Three ticks 100 ms apart, then the Model stops asking and the timer stops with it.
      const counted = yield* send("probe-counted", (reply) => reply === `counted=${before + 3}`);
      expect(counted).toBe(`counted=${before + 3}`);
      yield* Effect.sleep("1 second");
      const later = yield* send("probe-counted");
      expect(later).toBe(`counted=${before + 3}`);
    })));

  test("a recording that cannot be written stops, and resumes with what was logged meanwhile once it can", () =>
    run(Effect.gen(function* () {
      const { server } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const directory = `${server}/plugins/Minekube/recordings/${id}`;
      // Names start with the ISO start time: the last is the running revision's.
      const names = yield* fs.readDirectory(directory);
      const file = `${directory}/${Option.getOrElse(Array.last(Array.sort(names, String.Order)), () => "")}`;
      const before = yield* Effect.map(log, String.length);
      // Each told word is an entry; telling changes no count the other tests read.
      const tell = (word: string) =>
        Effect.andThen(send(`tell-probe ${word}`), send("probe-heard", String.includes(`:${word}:`)));
      // A file the server may not write fails every write, as a full disk does.
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* fs.chmod(file, 0o444);
          yield* tell("unwritten");
          yield* logged(before, `${id}: recording stopped`);
          yield* tell("held");
        }),
        fs.chmod(file, 0o644).pipe(Effect.orDie),
      );
      yield* logged(before, `${id}: recording resumed`);
      // It says so once the file takes writes again, then adds what it held: on a later turn of the server thread.
      // Every line whole, every entry once and in order, both told words among them; a line still being written is
      // read again.
      const told = (entries: ReadonlyArray<typeof RecordedEntry.Type>) =>
        Array.flatMap(entries, (entry) => (entry.message?._tag === "Told" ? entry.message.words ?? [] : []));
      const entries = yield* fs.readFileString(file).pipe(
        Effect.flatMap((text) => Schema.decodeEffect(Schema.Array(Schema.fromJsonString(RecordedEntry)))(String.split(String.trim(text), "\n"))),
        Effect.filterOrFail((read) => Array.contains(told(read), "held"), () => Unexpected.make({ message: "the held entry is not in the recording" })),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
      );
      const seqs = Array.flatMap(entries, (entry) => (entry.seq === undefined ? [] : [entry.seq]));
      const first = seqs[0] ?? 0;
      expect(seqs).toEqual(Array.range(first, first + seqs.length - 1));
      expect(told(entries)).toEqual(expect.arrayContaining(["unwritten", "held"]));
    })));

  test("a defect in a Command is reported and restarts the game instead of ending it", () =>
    run(Effect.gen(function* () {
      yield* send("probe-ask");
      yield* send("probe-ask");
      const mountedTwice = yield* send("probe-mounted", (reply) => reply === "mounted=2");
      expect(mountedTwice).toBe("mounted=2");
      const before = yield* Effect.map(log, String.length);
      yield* send("probe-crash");
      yield* logged(before, "InvalidPathException");
      yield* send("probe-ask");
      // The game runs again, from its init: one ask since the restart.
      const mountedOnce = yield* send("probe-mounted", (reply) => reply === "mounted=1");
      expect(mountedOnce).toBe("mounted=1");
    })));

  test("a game that keeps failing stays off instead of restarting in a loop", () =>
    run(Effect.gen(function* () {
      const before = yield* Effect.map(log, String.length);
      for (let crash = 0; crash < 3; crash++) yield* send("probe-crash"); // four failures within a minute
      yield* logged(before, "stays off until its next revision");
      yield* send("probe-ask");
      yield* send("probe-ask");
      // No game answers the asks: the last count stands.
      const mounted = yield* send("probe-mounted");
      expect(mounted).toBe("mounted=1");
    })));

  test("Instance.token is a JWT the network's key set verifies, signed by the connector, NoNetwork on a server without one, or TokenFailed", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { server, probe } = yield* setup;
      yield* install(probe);
      const audience = "https://backend.example";
      const reply = yield* send(`probe-token ${audience}`, String.startsWith("token="));
      const connectorFile = `${server}/plugins/Minekube/connector.json`;
      if (!(yield* fs.exists(connectorFile))) return expect(reply).toBe("token=NoNetwork");
      // A server with a connector must be in a network (claimed, or admitted as `mk server --network` does).
      expect(reply).not.toBe("token=NoNetwork");
      // Then the token verifies against the network's issuer, at the Minekube API its connector uses.
      const { directory } = yield* fs.readFileString(connectorFile).pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ConnectorConfig))));
      const token = String.slice(reply, "token=".length);
      const issuer = String.match(decodeJwt(token).iss ?? "", /^(.*)\/n\/[a-z0-9-]+$/);
      expect(Option.map(issuer, (match) => match[1])).toEqual(Option.some(new URL(directory.api).origin));
      const iss = Option.getOrElse(Option.map(issuer, (match) => match[0]), () => "");
      const verified = yield* Effect.tryPromise({
        try: () => jwtVerify(token, createRemoteJWKSet(new URL(`${iss}/jwks`)), { issuer: iss, audience, algorithms: ["EdDSA"] }),
        catch: (error) => Unexpected.make({ message: `the token does not verify: ${error instanceof Error ? error.message : "unknown"}` }),
      });
      const id = yield* instanceId(`${server}/plugins/Minekube/instance.key`);
      expect(verified.payload.sub).toBe(id);
      expect(verified.protectedHeader.kid).toBe(id);
      expect(verified.payload.labels).toMatchObject({ "minekube.com/platform": "paper" });
      // The connector gives no token for the API itself: the bundle gets a typed TokenFailed, not a defect.
      const forApi = yield* send(`probe-token ${new URL(directory.api).origin}/n/other`, String.startsWith("token="));
      expect(forApi).toBe("token=TokenFailed");
    })));

  test("the connector reports the bundles that run, knows which managed instance it is, if any, names its network, and signs a bundle's requests for its own network's instances only, as the Instances service makes them", () =>
    run(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { server, probe } = yield* setup;
      yield* install(probe);
      const self = yield* send("probe-self", String.startsWith("self="));
      const managed = yield* enrolled;
      // A managed instance (its host enrolled it) knows its name and generation from `Self`; a server that joined its
      // network itself (an invite, a trust rule, or no network at all) never hears it.
      if (managed) expect(self).toMatch(/^self=[a-z0-9-]+:[1-9][0-9]*$/u);
      else expect(self).toBe("self=NotManaged");
      const ask = (method: string, target: string) =>
        Effect.andThen(
          send(`probe-api ${method} ${target}`, (reply) => reply === "api=sent"),
          send("probe-api-result", (reply) => reply !== "api=waiting"),
        );
      // The Instances service, as a game uses it: through the connector, for the network it names now.
      const listInstances = (own: string) =>
        Effect.andThen(
          send(`probe-instances ${own}`, (reply) => reply === "instances=sent"),
          send("probe-instances-result", (reply) => reply !== "instances=waiting"),
        );
      if (!(yield* fs.exists(`${server}/plugins/Minekube/connector.json`))) {
        const none = yield* ask("GET", "/v1/networks/dev/instances");
        expect(none).toBe("api=NoNetwork");
        const noInstances = yield* listInstances("none");
        return expect(noInstances).toBe("instances=NoNetwork");
      }
      // The connector told the API which bundles run: the probe's whole digest among them.
      const digest = new Bun.CryptoHasher("sha256").update(probe).digest("hex");
      const before = yield* Effect.map(log, String.length);
      yield* install(`${probe}\n// reported\n`);
      yield* logged(before, "[connector] the runtime runs");
      yield* install(probe);
      yield* logged(before, String.slice(digest, 0, 12));
      // The network, as the issuer of the instance's tokens names it.
      const token = yield* send("probe-token https://backend.example", String.startsWith("token="));
      const network = Option.getOrElse(Option.map(String.match(decodeJwt(String.slice(token, "token=".length)).iss ?? "", /\/n\/([a-z0-9-]+)$/), (match) => match[1] ?? ""), () => "");
      expect(network).not.toBe("");
      // Its own network's instances: the API gets the request, signed, and answers on the server thread. They list this
      // server, with the bundles it reported: the probe's whole digest.
      const own = yield* ask("GET", `/v1/networks/${network}/instances?selector=minekube.com%2Fplatform%3Dpaper`);
      expect(own).toBe("api=200:Server thread");
      const id = yield* instanceId(`${server}/plugins/Minekube/instance.key`);
      const shows = (text: string) => send(`probe-api-body ${text}`, String.startsWith("contains="));
      const listsItself = yield* shows(id);
      expect(listsItself).toBe("contains=true");
      const listed = yield* listInstances(id);
      expect(listed).toBe(`instances=${network}:itself:Server thread`);
      // Interrupted long-polls give their places back at once; a server has eight of them.
      yield* send("probe-long-polls", (reply) => reply === "instances=sent");
      const polls = yield* send("probe-instances-result", (reply) => reply !== "instances=waiting");
      expect(polls).toBe("instances=0:ApiRefused:The connector refused the request: too many long-polls in flight: at most 8 at once");
      if (managed) {
        // The instance `Self` names is this server's, at the generation it said: its record names this key.
        const [name, generation = ""] = String.split(String.slice(self, "self=".length), ":");
        const record = yield* ask("GET", `/v1/networks/${network}/instances/${name}`);
        expect(record).toBe("api=200:Server thread");
        const named = yield* Effect.forEach([`"_tag":"Managed"`, `"name":"${name}"`, `"generation":${generation},`, `"id":"${id}"`], shows, { concurrency: 1 });
        expect(named).toEqual(["contains=true", "contains=true", "contains=true", "contains=true"]);
      }
      // The report of the bundles may still be on its way: ask again until the list shows it.
      const reported = yield* Effect.andThen(ask("GET", `/v1/networks/${network}/instances`), shows(digest)).pipe(
        Effect.filterOrFail((reply) => reply === "contains=true", (reply) => Unexpected.make({ message: `the list lacks the probe's digest: ${reply}` })),
        Effect.retry(Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: "10 seconds" }))),
      );
      expect(reported).toBe("contains=true");
      // Anything else never leaves the connector.
      for (const target of [
        "/v1/networks/other-network/instances",
        `/v1/networks/${network}/instances/../../../v1/peers`,
        `/v1/networks/${network}/instances/%2e%2e%2f%2e%2e%2fjoins`,
        `/v1/networks/${network}%2Finstances`,
        `//evil.example/v1/networks/${network}/instances`,
        `http://evil.example/v1/networks/${network}/instances`,
        `/v1/networks/${network}/instances?network=other-network`,
        `/v1/networks/${network}/instances/probe/enrollments`,
        "/v1/peers",
      ]) {
        const refused = yield* ask("GET", target);
        expect(`${target} ${refused}`).toBe(`${target} api=ApiRefused`);
      }
      const posted = yield* ask("DELETE", `/v1/networks/${network}/instances`);
      expect(posted).toBe("api=ApiRefused");
    })), 20_000);

  test("the profiler of the dev server answers its token only, and a swap of the game shows in its JS profile and a clean JFR", () =>
    run(Effect.gen(function* () {
      const { server, next } = yield* setup;
      const profiled = `${next}\n// profiled\n`;
      yield* profilerPromises({ id, install: installGame(server, id, profiled), revision: Effect.succeed(revision(next)) });
    })), 60_000);

  test("deleting the bundle uninstalls the game and its listeners", () =>
    run(Effect.gen(function* () {
      const { server, motd } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${server}/plugins/Minekube/games/${id}.js`);
      const reply = yield* ask((answer) => !String.startsWith(answer, "probe"));
      expect(reply).not.toContain("probe ");
      // Its command went with it.
      const told = yield* send("tell-probe hello");
      expect(told).toContain("Unknown or incomplete command");
      const description = yield* status;
      expect(description).toBe(motd);
    })));
});
