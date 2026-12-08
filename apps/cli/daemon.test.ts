import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Array, Deferred, Effect, Fiber, FileSystem, Layer, Option, Order, Record, Redacted, Schedule, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api, secretHeader } from "./api.ts";
import type { LaunchOptions } from "./client.ts";
import { DaemonSecret, Launcher, routes } from "./daemon.ts";
import { DownloadFailed } from "./installation.ts";
import { DevServer } from "./profiles.ts";

/** What the fake launcher was asked to start, in order. */
const launched: LaunchOptions[] = [];

const secret = "the-daemon-secret";
const withSecret = (value: string) => HttpApiClient.make(Api, { transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader(secretHeader, value)) });

const hello = `{"_tag":"Hello","version":2,"host":"native"}`;

/** A slot whose dev server never started: the daemon runs clients, which these tests are about. */
const noDevServer = (root: string) => Layer.succeed(DevServer, DevServer.of({ control: Effect.succeedNone, profiles: `${root}/profiles` }));

const secrets = (root: string) => Layer.succeed(DaemonSecret, DaemonSecret.of({ secret: Redacted.make(secret), file: `${root}/daemon.secret` }));

/**
 * Runs `f` against the daemon over real HTTP, with a fake client: a process that writes a log line
 * and a recording, then runs until the test completes `exit`.
 */
const run = <A, E>(f: (api: HttpApiClient.ForApi<typeof Api>, exit: Deferred.Deferred<number>) => Effect.Effect<A, E, HttpClient.HttpClient>) =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const exit = yield* Deferred.make<number>();
    const launcher = Layer.succeed(Launcher, Launcher.of({
      directory: (name) => Effect.succeed(`${root}/${name}`),
      // `Broken` fails to start, as a client whose runtime does not build.
      launch: (options) =>
        options.name === "Broken" ? Effect.fail(DownloadFailed.make({ what: "minekube-fabric-runtime.jar", reason: "the fabric-runtime build failed" })) : Effect.gen(function* () {
          const { name } = options;
          launched.push(options);
          yield* fs.makeDirectory(`${root}/${name}/logs`, { recursive: true });
          yield* fs.writeFileString(`${root}/${name}/logs/latest.log`, "[client] started\n");
          yield* fs.makeDirectory(`${root}/${name}/minekube/recordings/bot`, { recursive: true });
          yield* fs.writeFileString(`${root}/${name}/minekube/recordings/bot/run.ndjson`, `${hello}\n`);
          return { exitCode: Deferred.await(exit) };
        }).pipe(Effect.orDie),
    }));
    return yield* Effect.flatMap(HttpApiClient.make(Api), (api) => f(api, exit)).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point; the daemon's layer needs the directory and exit it made above.
      Effect.provide(HttpRouter.serve(routes.pipe(Layer.provide(launcher), Layer.provide(secrets(root)), Layer.provide(noDevServer(root)), Layer.provide(FetchHttpClient.layer)), { disableLogger: true, disableListenLog: true }).pipe(Layer.provideMerge(BunHttpServer.layerTest))),
    );
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)));

describe("Minekube daemon", () => {
  test("starts a client, lists it, refuses a second one by the same name, and stops it", () =>
    run((api) =>
      Effect.gen(function* () {
        const none = yield* api.clients.list();
        expect(none).toEqual([]);
        const created = yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        expect(created.state).toBe("starting");
        const listed = yield* api.clients.list().pipe(
          Effect.repeat({ until: (clients) => clients[0]?.state === "running", schedule: Schedule.spaced("10 millis"), times: 500 }),
        );
        expect(Array.map(listed, (client) => [client.name, client.state])).toEqual([["Tester", "running"]]);
        const again = yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } }).pipe(Effect.flip);
        expect(again._tag).toBe("ClientExists");
        yield* api.clients.remove({ params: { name: "Tester" } });
        const remaining = yield* api.clients.list();
        expect(remaining).toEqual([]);
        const gone = yield* api.clients.get({ params: { name: "Tester" } }).pipe(Effect.flip);
        expect(gone._tag).toBe("ClientNotFound");
      })
    ));

  test("starts a client as the Prism Launcher account the request names, which it reads itself and never answers with", () =>
    run((api) =>
      Effect.gen(function* () {
        const own = yield* withSecret(secret);
        const created = yield* own.clients.create({ payload: { name: "Notch", server: "play.example.com:25565", account: "069a79f444e94726a5befca90e38aaf5" } });
        expect(Array.sort(Record.keys(created), Order.String)).toEqual(["directory", "exitCode", "message", "name", "server", "state"]);
        yield* api.clients.list().pipe(
          Effect.repeat({ until: (clients) => clients[0]?.state === "running", schedule: Schedule.spaced("10 millis"), times: 500 }),
        );
        const options = Array.findLast(launched, (launch) => launch.name === "Notch");
        expect(Option.map(options, (launch) => [launch.server, launch.account])).toEqual(Option.some(["play.example.com:25565", "069a79f444e94726a5befca90e38aaf5"]));
        yield* api.clients.remove({ params: { name: "Notch" } });
      })
    ));

  test("starts a client as an account only for a request with its secret", () =>
    run((api) =>
      Effect.gen(function* () {
        const before = launched.length;
        const create = { payload: { name: "Notch", server: "play.example.com:25565", account: "Notch" } };
        const without = yield* api.clients.create(create).pipe(Effect.flip);
        expect(without._tag).toBe("AccountNeedsSecret");
        const other = yield* withSecret("a-guessed-secret-of-other-len");
        const guessed = yield* other.clients.create(create).pipe(Effect.flip);
        expect(guessed._tag).toBe("AccountNeedsSecret");
        const sameLength = yield* withSecret("the-daemon-secreT");
        const close = yield* sameLength.clients.create(create).pipe(Effect.flip);
        expect(close._tag).toBe("AccountNeedsSecret");
        expect(launched.length).toBe(before);
        const listed = yield* api.clients.list();
        expect(listed).toEqual([]);
        // Offline clients need none.
        yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        yield* api.clients.remove({ params: { name: "Tester" } });
      })
    ));

  test("runs no bundles in a client that plays as an account, given with it or installed later", () =>
    run(() =>
      Effect.gen(function* () {
        const own = yield* withSecret(secret);
        const given = yield* own.clients.create({ payload: { name: "Notch", server: "localhost:25569", account: "Notch", bundles: { bot: "export default 1;" } } }).pipe(Effect.flip);
        expect(given._tag).toBe("RunsNoBundles");
        yield* own.clients.create({ payload: { name: "Notch", server: "localhost:25569", account: "Notch" } });
        const installed = yield* own.bundles.install({ params: { name: "Notch", bundle: "bot" }, payload: "export default 1;" }).pipe(Effect.flip);
        expect(installed._tag).toBe("RunsNoBundles");
        const bundles = yield* own.bundles.list({ params: { name: "Notch" } });
        expect(bundles).toEqual([]);
        yield* own.clients.remove({ params: { name: "Notch" } });
      })
    ));

  test("answers only requests addressed to 127.0.0.1 or localhost, not a name that resolves there", () =>
    run(() =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const status = (host: string) =>
          client.execute(HttpClientRequest.get("/clients").pipe(HttpClientRequest.setHeader("host", host))).pipe(Effect.map((response) => response.status));
        const statuses = yield* Effect.forEach(["127.0.0.1:5475", "localhost:5475", "[::1]:5475", "localhost", "rebound.example:5475", "127.0.0.1.example"], status, { concurrency: 1 });
        expect(statuses).toEqual([200, 200, 200, 200, 421, 421]);
      })
    ));

  test("streams the client's state, log and recordings until it exits", () =>
    run((api, exit) =>
      Effect.gen(function* () {
        yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        const events = yield* api.clients.events({ params: { name: "Tester" } });
        const seen = yield* events.pipe(
          Stream.tap((event) => event._tag === "Recorded" ? Deferred.succeed(exit, 0) : Effect.void),
          Stream.runCollect,
        );
        const tags = Array.map(seen, (event) => event._tag === "State" ? `State:${event.state}` : event._tag);
        expect(tags).toContain("State:running");
        expect(seen).toContainEqual({ _tag: "Log", line: "[client] started" });
        expect(seen).toContainEqual({ _tag: "Recorded", bundle: "bot", frame: { _tag: "Hello", version: 2, host: "native" } });
        expect(tags.at(-1)).toBe("State:exited");
      })
    ));

  test("ends a client's events with what failed, without a trace, or once it is removed", () =>
    run((api) =>
      Effect.gen(function* () {
        yield* api.clients.create({ payload: { name: "Broken", server: "localhost:25569" } });
        const broken = yield* api.clients.events({ params: { name: "Broken" } });
        const failed = yield* Stream.runCollect(broken);
        expect(Array.last(failed)).toEqual(Option.some({ _tag: "State", state: "failed", exitCode: null, message: "minekube-fabric-runtime.jar: the fabric-runtime build failed" }));
        yield* api.clients.create({ payload: { name: "Removed", server: "localhost:25569" } });
        const events = yield* api.clients.events({ params: { name: "Removed" } });
        const seen = yield* Effect.forkChild(Stream.runCollect(events));
        yield* api.clients.remove({ params: { name: "Removed" } });
        const ended = yield* Fiber.join(seen);
        expect(Array.last(ended)).toEqual(Option.some({ _tag: "State", state: "exited", exitCode: null, message: "stopped" }));
      })
    ));

  test("installs, lists and uninstalls a client's bundles", () =>
    run((api) =>
      Effect.gen(function* () {
        yield* api.clients.create({ payload: { name: "Tester", server: "localhost:25569" } });
        yield* api.bundles.install({ params: { name: "Tester", bundle: "bot" }, payload: "export default 1;" });
        const installed = yield* api.bundles.list({ params: { name: "Tester" } });
        expect(installed).toEqual(["bot"]);
        yield* api.bundles.uninstall({ params: { name: "Tester", bundle: "bot" } });
        const uninstalled = yield* api.bundles.list({ params: { name: "Tester" } });
        expect(uninstalled).toEqual([]);
        const missing = yield* api.bundles.list({ params: { name: "Nobody" } }).pipe(Effect.flip);
        expect(missing._tag).toBe("ClientNotFound");
      })
    ));
});
