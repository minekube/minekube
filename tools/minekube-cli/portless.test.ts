/**
 * portless's names for the services of `mk dev`: the labels, URLs and ports it picks, and a proxy it starts on a state
 * of the test's own, which routes a name to its service while the scope lasts and drops it after.
 */
import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Array, ConfigProvider, Effect, FileSystem, Layer, Option, Path, Record, Schedule, Schema, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { dnsLabel, hostnameOf, loopbackUrls, namedUrls, proxyPorts, runningProxy, urlOf, worktreeLabel } from "./portless.ts";

describe("portless names", () => {
  test("a project or branch becomes one DNS label", () => {
    expect(dnsLabel("Tui_Game")).toBe("tui-game");
    expect(dnsLabel("--fix/ui--")).toBe("fix-ui");
    expect(dnsLabel(String.repeat("a", 80)).length).toBe(63);
  });

  test("a linked worktree's label goes in front, as portless puts it", () => {
    expect(hostnameOf({ service: "devtools", project: "hub", worktree: Option.none() })).toBe("devtools.hub.localhost");
    expect(hostnameOf({ service: "api", project: "hub", worktree: Option.some("login") })).toBe("login.api.hub.localhost");
  });

  test("a URL names its port only when its scheme does not imply it", () => {
    expect(urlOf({ hostname: "devtools.hub.localhost", proxy: { port: 443, tls: true } })).toBe("https://devtools.hub.localhost");
    expect(urlOf({ hostname: "devtools.hub.localhost", proxy: { port: 8443, tls: true } })).toBe("https://devtools.hub.localhost:8443");
    expect(urlOf({ hostname: "devtools.hub.localhost", proxy: { port: 80, tls: false } })).toBe("http://devtools.hub.localhost");
    expect(urlOf({ hostname: "devtools.hub.localhost", proxy: { port: 8080, tls: false } })).toBe("http://devtools.hub.localhost:8080");
  });

  test("the proxy starts on PORTLESS_PORT, else on portless's default, then on one that needs no sudo", () => {
    expect(proxyPorts({ configured: Option.some(1355), tls: true })).toEqual([1355]);
    expect(proxyPorts({ configured: Option.none(), tls: true })).toEqual([443, 8443]);
    expect(proxyPorts({ configured: Option.none(), tls: false })).toEqual([80, 8080]);
  });
});

/** A port nothing listens on now. */
const freePort = Effect.sync(() => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
  const { port } = server;
  server.stop(true);
  return port;
});

/** What the proxy on `port` answers for `hostname`, once it answers `status`: it reloads its routes as their file changes. */
const until = ({ port, hostname, status }: { readonly port: number; readonly hostname: string; readonly status: number }) =>
  through({ port, hostname }).pipe(
    Effect.filterOrFail((answer) => answer.status === status, (answer) => answer),
    Effect.retry(Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "5 seconds" }))),
    Effect.match({ onFailure: (answer) => answer, onSuccess: (answer) => answer }),
  );

/** What the proxy on `port` answers for `hostname`. */
const through = ({ port, hostname }: { readonly port: number; readonly hostname: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.get(`http://127.0.0.1:${port}/`).pipe(HttpClientRequest.setHeader("host", hostname)));
    const body = yield* response.text;
    return { status: response.status, text: body };
  }).pipe(Effect.orDie);

const services = Layer.merge(BunServices.layer, FetchHttpClient.layer);

/** Expects what `effect` answers to equal `expected`. */
const is = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) => Effect.map(effect, (actual) => {
  expect(actual).toEqual(expected);
});

/** portless's routes file, as far as the tests read it. */
const Routes = Schema.fromJsonString(Schema.Array(Schema.Struct({ hostname: Schema.String, pid: Schema.Int })));

/** A stand-in for a proxy of portless's on a port of its own: it answers as one, with `X-Portless: 1`, or as another server. */
const fakeProxy = (portless: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("", { headers: portless ? { "X-Portless": "1" } : {} }) })),
    (server) => Effect.sync(() => void server.stop(true)),
  ).pipe(Effect.map((server) => server.port ?? 0));

/** A state folder of portless's with `files` in it. */
const stateWith = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-portless-" });
    for (const [name, content] of Record.toEntries(files)) yield* fs.writeFileString(path.join(state, name), content);
    return state;
  });

/** The routes portless's file holds now, by hostname, with their owners. */
const routesIn = (state: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(state, "routes.json")).pipe(Effect.orElseSucceed(() => "[]"));
    const routes = yield* Schema.decodeEffect(Routes)(text);
    return Array.map(routes, ({ hostname, pid }) => ({ hostname, pid }));
  });

const env = (values: Readonly<Record<string, string>>) => ConfigProvider.layer(ConfigProvider.fromUnknown(values));

describe("runningProxy", () => {
  test("is the proxy that answers as portless on the port of proxy.port, whatever its pid file says", () =>
    Effect.gen(function* () {
      const port = yield* fakeProxy(true);
      // pid 1 is root's: kill(1, 0) fails with EPERM, a running process all the same. The answer decides.
      const state = yield* stateWith({ "proxy.port": `${port}\n`, "proxy.pid": "1\n" });
      yield* is(runningProxy(state), Option.some({ port, tls: false, beyondLoopback: false }));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test("is none for a stale state (its port answers nothing) or another server on the port", () =>
    Effect.gen(function* () {
      const stale = yield* stateWith({ "proxy.port": `${yield* freePort}`, "proxy.pid": `${process.pid}` });
      yield* is(runningProxy(stale), Option.none());
      const other = yield* fakeProxy(false);
      const state = yield* stateWith({ "proxy.port": `${other}` });
      yield* is(runningProxy(state), Option.none());
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));

  test("one in LAN mode, bound to every interface, or unprivileged listens beyond loopback", () =>
    Effect.gen(function* () {
      const port = yield* fakeProxy(true);
      for (const marker of [{ "proxy.lan": "192.168.1.20" }, { "proxy.unprivileged": "1" }, { "proxy.bind": "wildcard\n" }]) {
        const state = yield* stateWith({ "proxy.port": `${port}`, ...marker });
        yield* is(Effect.map(runningProxy(state), Option.map((proxy) => proxy.beyondLoopback)), Option.some(true));
      }
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise));
});

describe("worktreeLabel", () => {
  test("none in a main checkout or outside git; a linked worktree's branch, its last part, or its folder when detached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        spawner.exitCode(ChildProcess.make("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-worktrees-" });
      const main = path.join(root, "main");
      yield* fs.makeDirectory(main);
      yield* is(worktreeLabel(main), Option.none());
      yield* git(main, ["init", "-q", "-b", "main"]);
      yield* git(main, ["commit", "-q", "--allow-empty", "-m", "first"]);
      yield* is(worktreeLabel(main), Option.none());
      yield* git(main, ["worktree", "add", "-q", "-b", "team/Login_Flow", path.join(root, "login")]);
      yield* is(worktreeLabel(path.join(root, "login")), Option.some("login-flow"));
      yield* git(main, ["worktree", "add", "-q", "--detach", path.join(root, "review-3")]);
      yield* is(worktreeLabel(path.join(root, "review-3")), Option.some("review-3"));
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise), 30_000);
});

describe("namedUrls", () => {
  test("starts the proxy when none answers, on loopback only whatever the state saved, routes each name while the scope lasts, and drops it after", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // An earlier proxy of the state was unprivileged: the one mk starts is not, so it binds loopback only.
      const state = yield* stateWith({ "proxy.unprivileged": "1" });
      const proxyPort = yield* freePort;
      const devtools = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("devtools") });
      yield* Effect.addFinalizer(() => Effect.sync(() => void devtools.stop(true)));
      // The proxy outlives the session, as it does for mk dev: the test stops it.
      yield* Effect.addFinalizer(() =>
        Effect.flatMap(fs.readFileString(path.join(state, "proxy.pid")), (pid) => Effect.sync(() => process.kill(Number.parseInt(String.trim(pid), 10), "SIGTERM"))).pipe(Effect.ignore)
      );
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-portless-project-" });
      const urls = yield* Effect.scoped(Effect.gen(function* () {
        const named = yield* namedUrls({ project: "Tui Game", root, ports: { devtools: devtools.port ?? 0, api: 1, daemon: 2 } }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test sets the environment the session reads.
          Effect.provide(env({ PORTLESS_STATE_DIR: state, PORTLESS_PORT: `${proxyPort}`, HOME: state })),
        );
        // No trusted CA in a fresh state: plain HTTP on the name.
        expect(named.devtools).toBe(`http://devtools.tui-game.localhost:${proxyPort}`);
        const answer = yield* until({ port: proxyPort, hostname: `devtools.tui-game.localhost:${proxyPort}`, status: 200 });
        expect(answer).toEqual({ status: 200, text: "devtools" });
        return named;
      }));
      expect(urls.api).toBe(`http://api.tui-game.localhost:${proxyPort}`);
      yield* is(fs.exists(path.join(state, "proxy.unprivileged")), false);
      const after = yield* until({ port: proxyPort, hostname: `devtools.tui-game.localhost:${proxyPort}`, status: 404 });
      expect(after.status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise), 30_000);

  test("uses a proxy that answers, starting none, and owns its routes until the scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const port = yield* fakeProxy(true);
      const state = yield* stateWith({ "proxy.port": `${port}` });
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-portless-project-" });
      yield* Effect.scoped(Effect.gen(function* () {
        const urls = yield* namedUrls({ project: "hub", root, ports: { devtools: 4774, api: 4776, daemon: 4775 } }).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test sets the environment the session reads.
          Effect.provide(env({ PORTLESS_STATE_DIR: state, HOME: state })),
        );
        expect(urls.daemon).toBe(`http://daemon.hub.localhost:${port}`);
        yield* is(routesIn(state), [
          { hostname: "devtools.hub.localhost", pid: process.pid },
          { hostname: "api.hub.localhost", pid: process.pid },
          { hostname: "daemon.hub.localhost", pid: process.pid },
        ]);
      }));
      yield* is(routesIn(state), []);
      // Started none: a proxy it started would have written its pid.
      yield* is(fs.exists(path.join(state, "proxy.pid")), false);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise), 30_000);

  test("shows a proxy that missed the change of its routes file the file again, until it routes the name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = yield* stateWith({});
      const routesFile = path.join(state, "routes.json");
      // As portless's proxy when the events of the write came under the temporary file's name: it knows the routes it
      // read before, and reads the file again only on the next change it sees, here a change of its time.
      let seen = Option.none<number>();
      const proxy = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
          const now = Bun.file(routesFile).lastModified;
          const known = Option.isSome(seen) && seen.value !== now;
          if (Option.isNone(seen)) seen = Option.some(now);
          return known ? new Response("devtools", { headers: { "X-Portless": "1" } }) : new Response("No app registered for it", { status: 404, headers: { "X-Portless": "1" } });
        } })),
        (server) => Effect.sync(() => void server.stop(true)),
      );
      yield* fs.writeFileString(path.join(state, "proxy.port"), `${proxy.port ?? 0}`);
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-portless-project-" });
      yield* namedUrls({ project: "hub", root, ports: { devtools: 4774, api: 4776, daemon: 4775 } }).pipe(
        Effect.scoped,
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test sets the environment the session reads.
        Effect.provide(env({ PORTLESS_STATE_DIR: state, HOME: state })),
      );
      const answer = yield* through({ port: proxy.port ?? 0, hostname: "devtools.hub.localhost" });
      expect(answer).toEqual({ status: 200, text: "devtools" });
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise), 30_000);

  test("routes nothing through a proxy that listens beyond loopback: the services have no login", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const port = yield* fakeProxy(true);
      const state = yield* stateWith({ "proxy.port": `${port}`, "proxy.lan": "192.168.1.20" });
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "minekube-portless-project-" });
      const urls = yield* namedUrls({ project: "hub", root, ports: { devtools: 4774, api: 4776, daemon: 4775 } }).pipe(
        Effect.scoped,
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test sets the environment the session reads.
        Effect.provide(env({ PORTLESS_STATE_DIR: state, HOME: state })),
      );
      expect(urls).toEqual(loopbackUrls({ devtools: 4774, api: 4776, daemon: 4775 }));
      yield* is(routesIn(state), []);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise), 30_000);

  test("PORTLESS=0 leaves the services at their loopback ports", () =>
    namedUrls({ project: "hub", root: ".", ports: { devtools: 4774, api: 4776, daemon: 4775 } }).pipe(
      Effect.map((urls) => expect(urls).toEqual({ devtools: "http://127.0.0.1:4774", api: "http://127.0.0.1:4776", daemon: "http://127.0.0.1:4775" })),
      Effect.scoped,
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test is the entry point.
      Effect.provide(Layer.merge(env({ PORTLESS: "0" }), services)),
      Effect.runPromise,
    ));
});
