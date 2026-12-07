/**
 * Names for the HTTP services of `mk dev` through portless (https://portless.sh): `devtools.<project>.localhost` rather
 * than a port to remember, with a linked worktree's label in front, as portless names its own apps. For a person at a
 * terminal only: agents, pipes and tests keep the loopback URLs.
 *
 * `mk dev` uses portless's proxy if one answers, as portless itself finds it (a request whose answer says
 * `X-Portless: 1`), and otherwise starts it, detached, so it outlives `mk dev` and other worktrees share it: on
 * portless's default port when this user may bind it, else on one above 1024, on loopback only. It never asks for sudo
 * and never trusts portless's CA: it serves HTTPS only when that CA is trusted already, else plain HTTP on the same
 * names. A proxy that listens beyond this machine (`--lan`, `--bind-all`, an unprivileged one that may bind every
 * interface) gets no routes: it would put the services, which have no login, on the network.
 *
 * Each name is a route owned by `mk dev`'s process, so the proxy drops it when `mk dev` is gone, even killed. Minecraft's
 * TCP cannot go through it: players reach the relay as before. `PORTLESS=0` leaves it out, as for portless's own apps.
 */
import { fileURLToPath } from "node:url";
import { Array, Config, Console, DateTime, Effect, FileSystem, Option, Path, Schedule, Schema, Stream, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PORTLESS_HEADER } from "portless";
import { localUrl } from "./addresses.ts";
import { launch } from "./processes.ts";

/** Why portless names nothing, or not a service: said once, and the loopback URL stays. */
export class PortlessUnavailable extends Schema.TaggedError<PortlessUnavailable, { readonly brand: unique symbol }>()("PortlessUnavailable", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A proxy that answers: the port it listens on, whether it serves HTTPS, and whether it listens beyond loopback. */
export interface Proxy {
  readonly port: number;
  readonly tls: boolean;
  readonly beyondLoopback: boolean;
}

/** The HTTP services of a dev slot that people open, by their ports. */
export interface Services<A> {
  readonly devtools: A;
  readonly api: A;
  readonly daemon: A;
}

/** How long a route's write may take before the service keeps its loopback URL: portless's lock waits up to 15 s. */
const routeWithin = "1 second";

/** `text` as one DNS label: lowercase letters, digits and `-`, at most 63 characters. */
export const dnsLabel = (text: string) =>
  String.slice(String.replace(/^-+|-+$/gu, "")(String.replace(/[^a-z0-9-]+/gu, "-")(String.toLowerCase(text))), 0, 63);

/** The name of `service` of `project`, behind a linked worktree's label as portless puts it: `<label>.<service>.<project>.localhost`. */
export const hostnameOf = ({ service, project, worktree }: { readonly service: string; readonly project: string; readonly worktree: Option.Option<string> }) =>
  `${Option.match(worktree, { onNone: () => "", onSome: (label) => `${label}.` })}${service}.${project}.localhost`;

/** The URL of `hostname` through `proxy`, without the port its scheme implies. */
export const urlOf = ({ hostname, proxy }: { readonly hostname: string; readonly proxy: { readonly port: number; readonly tls: boolean } }) =>
  `${proxy.tls ? "https" : "http"}://${hostname}${proxy.port === (proxy.tls ? 443 : 80) ? "" : `:${proxy.port}`}`;

/**
 * The ports to start the proxy on, in turn: `PORTLESS_PORT` if set, else portless's default for its scheme, then one
 * that needs no sudo.
 */
export const proxyPorts = ({ configured, tls }: { readonly configured: Option.Option<number>; readonly tls: boolean }): ReadonlyArray<number> =>
  Option.match(configured, { onSome: (port) => [port], onNone: () => (tls ? [443, 8443] : [80, 8080]) });

/** The services at their loopback ports, as commands and agents reach them. */
export const loopbackUrls = (ports: Services<number>): Services<string> => ({ devtools: localUrl(ports.devtools), api: localUrl(ports.api), daemon: localUrl(ports.daemon) });

/** portless's state: `PORTLESS_STATE_DIR`, else `.portless` in the home folder, which a proxy started with sudo uses too. */
const stateDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("PORTLESS_STATE_DIR"));
  if (Option.isSome(configured)) return configured.value;
  const home = yield* Config.String("HOME").pipe(Config.orElse(() => Config.String("USERPROFILE")));
  return path.join(home, ".portless");
});

/** How the probe reaches a proxy over HTTPS: its certificate is portless's own, for the names, not for 127.0.0.1. */
const toProxy: BunFetchRequestInit = { tls: { rejectUnauthorized: false } };

/** Whether a portless proxy answers on loopback at `port`: its answer says `X-Portless: 1`. */
const answers = ({ port, tls }: { readonly port: number; readonly tls: boolean }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.head(`${tls ? "https" : "http"}://127.0.0.1:${port}/`));
    return response.headers[String.toLowerCase(PORTLESS_HEADER)] === "1";
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, toProxy),
    Effect.timeout("1 second"),
    Effect.tapCause((cause) => Effect.logDebug("no portless proxy answers", { port, tls, cause })),
    Effect.orElseSucceed(() => false),
  );

/**
 * The proxy of the state in `state`, if one answers: on the port in `proxy.port` (443 without it, as portless's root
 * proxy), over HTTPS when `proxy.tls` is there. A pid file says nothing: a proxy of root's (443) is another user's
 * process, and one from before a reboot is gone.
 */
export const runningProxy = (state: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const read = (name: string) => fs.readFileString(path.join(state, name)).pipe(Effect.map(String.trim), Effect.option);
    const there = (name: string) => fs.exists(path.join(state, name)).pipe(Effect.orElseSucceed(() => false));
    const portFile = yield* read("proxy.port");
    const written = Option.filter(Option.map(portFile, (text) => Number.parseInt(text, 10)), Number.isInteger);
    const port = Option.getOrElse(written, () => 443);
    const tls = (yield* there("proxy.tls")) || Option.isNone(written);
    if (!(yield* answers({ port, tls }))) return Option.none<Proxy>();
    // Its LAN mode (`proxy.lan`), a bind to every interface (`proxy.bind`), or an unprivileged one, which binds every
    // interface where loopback needs root.
    const bind = yield* read("proxy.bind");
    const beyondLoopback = (yield* there("proxy.lan")) || (yield* there("proxy.unprivileged")) || Option.contains(bind, "wildcard");
    return Option.some<Proxy>({ port, tls, beyondLoopback });
  });

/** Whether `command` exits with 0, quietly. */
const succeeds = (command: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
    spawner.exitCode(ChildProcess.make(command, args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))).pipe(
    Effect.map((code) => code === 0),
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  );

/** The bundles of trusted CAs on Linux, as portless trusts its CA into them: Debian's, Arch's and Fedora's. */
const linuxBundles = ["/etc/ssl/certs/ca-certificates.crt", "/etc/ca-certificates/extracted/tls-ca-bundle.pem", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem"];

/** Whether this machine trusts portless's CA in `state`, as `portless trust` makes it: never asked here. */
const trusted = (state: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ca = path.join(state, "ca.pem");
    if (!(yield* fs.exists(ca).pipe(Effect.orElseSucceed(() => false)))) return false;
    if (process.platform === "darwin") return yield* succeeds("security", ["verify-cert", "-c", ca, "-L", "-p", "ssl"]);
    if (process.platform !== "linux") return false;
    for (const bundle of linuxBundles) {
      const there = yield* fs.exists(bundle).pipe(Effect.orElseSucceed(() => false));
      if (there && (yield* succeeds("openssl", ["verify", "-no-CApath", "-CAfile", bundle, ca]))) return true;
    }
    return false;
  });

/** Whether this process may listen on `port` on loopback: a port below 1024 needs root on most systems. */
const bindable = (port: number) =>
  Effect.try({
    try: () => {
      const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data: () => undefined } });
      server.stop(true);
    },
    catch: () => "taken",
  }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/** A file of this package, as the Bun that runs `mk` runs it. */
const beside = (file: string) => Effect.map(Path.Path, (path) => path.join(path.dirname(fileURLToPath(import.meta.url)), file));

/** portless's command line, from the package `mk` depends on. */
const portlessCli = Effect.map(Path.Path, (path) => path.join(path.dirname(fileURLToPath(import.meta.resolve("portless"))), "cli.js"));

/**
 * The environment of a proxy `mk` starts: on loopback only (127.0.0.1 and ::1), whatever an earlier proxy of the state
 * saved (`proxy.unprivileged`, `proxy.lan`, which it then removes), and never touching the hosts file: `*.localhost`
 * resolves to loopback in browsers without it. portless 0.19 has no listener on port 80 to redirect to HTTPS.
 */
export const proxyEnvironment = (state: string) => ({
  PORTLESS_STATE_DIR: state,
  PORTLESS_UNPRIVILEGED: "0",
  PORTLESS_LAN: "0",
  PORTLESS_SYNC_HOSTS: "0",
});

/** Starts portless's proxy for `state`, detached, on the first port of `proxyPorts` this user may bind. */
const startProxy = (state: string) =>
  Effect.gen(function* () {
    const tls = yield* trusted(state);
    const configured = yield* Config.option(Config.Int("PORTLESS_PORT"));
    const ports = proxyPorts({ configured, tls });
    const free = yield* Effect.filter(ports, bindable);
    const port = Array.head(free);
    if (Option.isNone(port)) return yield* PortlessUnavailable.make({ reason: `none of the ports ${Array.join(Array.map(ports, globalThis.String), ", ")} is free to listen on` });
    const cli = yield* portlessCli;
    const exited = yield* launch({
      command: [process.execPath, cli, "proxy", "start", tls ? "--https" : "--no-tls", "--port", `${port.value}`, "--skip-trust"],
      env: proxyEnvironment(state),
      peek: "3 seconds",
    }).pipe(Effect.mapError((reason) => PortlessUnavailable.make({ reason })));
    if (Option.isSome(exited) && exited.value !== 0) return yield* PortlessUnavailable.make({ reason: `portless proxy start exited with code ${exited.value}; see ${state}/proxy.log` });
    const started = yield* runningProxy(state);
    return yield* Effect.fromOption(started).pipe(Effect.mapError(() => PortlessUnavailable.make({ reason: `the proxy it started on port ${port.value} does not answer; see ${state}/proxy.log` })));
  });

/**
 * A linked worktree's label, as portless gives it: the last part of its branch, or its folder on a detached HEAD. None
 * in a main checkout, or outside git.
 */
export const worktreeLabel = (root: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const git = (args: ReadonlyArray<string>) =>
      spawner.string(ChildProcess.make("git", ["-C", root, ...args], { stdin: "ignore", stderr: "ignore" })).pipe(Effect.map(String.trim), Effect.option);
    const dirs = yield* git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
    const [gitDir, common] = Option.match(dirs, { onNone: () => [], onSome: (text) => String.split(text, "\n") });
    if (gitDir === undefined || common === undefined || gitDir === common) return Option.none<string>();
    const symbolic = yield* git(["symbolic-ref", "--short", "-q", "HEAD"]);
    const branch = Option.filter(symbolic, String.isNonEmpty);
    const top = yield* git(["rev-parse", "--show-toplevel"]);
    const named = Option.orElse(Option.flatMap(branch, (name) => Array.last(String.split(name, "/"))), () => Option.map(top, (folder) => path.basename(folder)));
    return Option.filter(Option.map(named, dnsLabel), String.isNonEmpty);
  }).pipe(Effect.scoped);

/** Whether the proxy on `port` (plain HTTP) still answers for `hostname` that it knows no such app. */
const unknownTo = ({ port, hostname }: { readonly port: number; readonly hostname: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(HttpClientRequest.get(`http://127.0.0.1:${port}/`).pipe(HttpClientRequest.setHeader("host", hostname)));
    const text = yield* response.text;
    return response.status === 404 && String.includes("No app registered")(text);
  }).pipe(Effect.timeout("1 second"), Effect.orElseSucceed(() => false));

/**
 * Until the plain-HTTP proxy on `port` knows `hostname`, for at most 2 s: it reloads its routes when it sees the file
 * change, and on macOS the events of a write and rename can come together under the temporary file's name, which it
 * ignores, so it would never learn the route. Each time it does not know it yet, `routes.json` is touched, an event of
 * that name. A proxy over HTTPS reads the file again by its time anyway.
 */
const noticed = ({ state, port, hostname }: { readonly state: string; readonly port: number; readonly hostname: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(state, "routes.json");
    const missed = yield* unknownTo({ port, hostname });
    if (!missed) return;
    const now = yield* Effect.map(DateTime.now, DateTime.toDateUtc);
    yield* fs.utimes(file, now, now);
    return yield* PortlessUnavailable.make({ reason: `the proxy has not read ${file} again` });
  }).pipe(
    Effect.retry(Schedule.spaced("200 millis").pipe(Schedule.upTo({ duration: "2 seconds" }))),
    Effect.tapError((error) => Effect.logDebug(`portless's proxy does not route ${hostname} yet: ${error.message}`)),
    Effect.ignore,
  );

/** Runs the route script with `args`, within `routeWithin`: past it, it is killed and the route is not there. */
const routes = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const script = yield* beside("portless-routes.ts");
    const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [script, ...args], { stdin: "ignore", stdout: "ignore" }));
    const [said, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode], { concurrency: 2 });
    if (code !== 0) return yield* PortlessUnavailable.make({ reason: String.trim(said) || `its routes file answered with code ${code}` });
  }).pipe(
    Effect.scoped,
    Effect.mapError((error) => (error._tag === "PortlessUnavailable" ? error : PortlessUnavailable.make({ reason: error.message }))),
    Effect.timeoutOrElse({ duration: routeWithin, orElse: () => Effect.fail(PortlessUnavailable.make({ reason: `its routes file stayed locked for ${routeWithin}` })) }),
  );

/**
 * The URLs people open for `ports`, named through portless while the scope lasts: `<service>.<project>.localhost` on
 * the proxy, started if none answers. Each one portless cannot name is its loopback URL, and `mk dev` says why once:
 * no proxy starts, the proxy listens beyond loopback, another process owns the name, or its routes file stays locked.
 */
export const namedUrls = ({ project, root, ports }: { readonly project: string; readonly root: string; readonly ports: Services<number> }) =>
  Effect.gen(function* () {
    const plain = loopbackUrls(ports);
    const off = yield* Config.String("PORTLESS").pipe(Config.withDefault(""));
    if (off === "0") return plain;
    const state = yield* stateDirectory;
    const found = yield* runningProxy(state);
    const proxy = yield* (Option.isSome(found) ? Effect.succeed(found.value) : startProxy(state)).pipe(
      Effect.tapError((error) => Console.error(`The services are at 127.0.0.1, without names: portless's proxy does not run (${error.message})`)),
      Effect.option,
    );
    if (Option.isNone(proxy)) return plain;
    if (proxy.value.beyondLoopback) {
      yield* Console.error(`The services are at 127.0.0.1, without names: portless's proxy on port ${proxy.value.port} listens beyond this machine, and they have no login`);
      return plain;
    }
    const worktree = yield* worktreeLabel(root);
    const owner = `${process.pid}`;
    const named = (service: keyof Services<number>) => {
      const hostname = hostnameOf({ service, project: dnsLabel(project), worktree });
      return Effect.acquireRelease(
        routes(["register", state, owner, `${ports[service]}`, hostname]),
        () => routes(["remove", state, owner, hostname]).pipe(Effect.tapError((error) => Effect.logDebug(`the route of ${hostname} stays until its owner is gone: ${error.message}`)), Effect.ignore),
      ).pipe(
        Effect.andThen(proxy.value.tls ? Effect.void : noticed({ state, port: proxy.value.port, hostname })),
        Effect.as(urlOf({ hostname, proxy: proxy.value })),
        Effect.catch((error) => Effect.as(Console.error(`${service} is at 127.0.0.1, without a name: portless does not route ${hostname} (${error.message})`), plain[service])),
      );
    };
    return yield* Effect.all({ devtools: named("devtools"), api: named("api"), daemon: named("daemon") }, { concurrency: 1 });
  });
