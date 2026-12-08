/**
 * The process host: which token an instance starting now needs, and `reconcile` with a fake java, a shell script that
 * runs until SIGTERM, so starts, graceful stops, removals, pid files and the lock run as they do with a server.
 */
import { BunServices } from "@effect/platform-bun";
import type { Observed } from "@minekube/network/Instances";
import { describe, expect, test } from "bun:test";
import { Array, Clock, ConfigProvider, Effect, Exit, FileSystem, Layer, Option, Order, Path, Schedule, Schema, Scope, Stream, String } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type AssignedSpec, type DevelopmentGrant, granted, holdInstances, InstanceRcon, instancesHolder, instanceMarker, processHost, propertyArguments, rconFile, tokenFor } from "./host.ts";
import { offlineUuid, productionEnvironment } from "./development.ts";

describe("the token an instance needs to start", () => {
  const member = String.repeat("ab", 32);

  test("a held token for the generation is enough", () => {
    expect(tokenFor({ enroll: true, member: undefined, hasKey: false, holdsToken: true })).toEqual({ _tag: "None" });
    expect(tokenFor({ enroll: false, member, hasKey: false, holdsToken: true })).toEqual({ _tag: "None" });
  });

  test("an instance the API has no key of enrolls one, whether it made a key already or not", () => {
    expect(tokenFor({ enroll: true, member: undefined, hasKey: false, holdsToken: false })).toEqual({ _tag: "Enroll" });
    expect(tokenFor({ enroll: true, member: undefined, hasKey: true, holdsToken: false })).toEqual({ _tag: "Enroll" });
  });

  test("a bound key the instance still has needs nothing: never a re-key", () => {
    expect(tokenFor({ enroll: false, member, hasKey: true, holdsToken: false })).toEqual({ _tag: "None" });
  });

  test("a bound key whose file is gone is re-keyed by the id the API names", () => {
    expect(tokenFor({ enroll: false, member, hasKey: false, holdsToken: false })).toEqual({ _tag: "Rekey", key: member });
  });
});

/**
 * A java that says it started, and stops at `stop` on its console (stdin) or at SIGTERM, as Paper does. The console
 * reads a copy of stdin (fd 3): a POSIX sh such as Linux's dash gives a background job /dev/null as its stdin before
 * the job's own redirections, so `<&0` there reads nothing.
 */
const fakeJava = `#!/bin/sh
trap 'echo stopping; kill $console 2>/dev/null; exit 0' TERM
echo "started MINEKUBE_DEV=$MINEKUBE_DEV MINEKUBE_DEV_OPS=$MINEKUBE_DEV_OPS MINEKUBE_API=$MINEKUBE_API MINEKUBE_LOGIN_TOKEN=$MINEKUBE_LOGIN_TOKEN $*"
echo 'Done (0.1s)! For help, type "help"'
exec 3<&0
while read -r line; do [ "$line" = stop ] && kill -TERM $$; done <&3 >/dev/null 2>&1 &
console=$!
exec 3<&-
while :; do sleep 0.05; done
`;

/** The developer the host makes an operator of its servers. */
const developer = { id: "36532b5e-c442-4dbb-a24c-c7e55d0f979a", name: "Alex" };

/** A development instance, as mk dev asks for one. */
const spec: AssignedSpec = {
  platform: "paper", version: "26.3", resources: { memoryMiB: 512 }, volumes: { "/data": { name: "world", sizeMiB: 64 } },
  development: { operators: [developer], console: true },
};

/** mk dev's host: players reach it through a relay on loopback, its API is the local one, which makes no login tokens here. */
const devGrant: DevelopmentGrant = { loopbackOnly: true, loginApi: Option.none(), motd: "tui-game · login" };

class Waiting extends Schema.TaggedError<Waiting, { readonly brand: unique symbol }>()("Waiting", { reason: Schema.String }) {}

/** Until `check` holds, for at most 10 seconds. */
const eventually = <E, R>(reason: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.flatMap(check, (ok) => (ok ? Effect.void : Effect.fail(Waiting.make({ reason })))).pipe(
    Effect.retry({ schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "10 seconds" })), while: Schema.is(Waiting) }),
  );

/** Expects what `effect` answers to equal `expected`. */
const expectThat = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) => Effect.map(effect, (actual) => {
  expect(actual).toEqual(expected);
});

const alive = (pid: number) => Effect.try({ try: () => process.kill(pid, 0), catch: () => "gone" }).pipe(Effect.as(true), Effect.orElseSucceed(() => false));

/** Runs `command` in a shell that leaves it running in the background, and answers its pid. */
const background = (command: string) =>
  Effect.scoped(Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // Not a process group of its own, which ends with the shell: the command outlives it.
    const handle = yield* spawner.spawn(ChildProcess.make("sh", ["-c", `${command} >/dev/null 2>&1 & echo $!`], { stdin: "ignore", detached: false }));
    const out = yield* Stream.mkString(Stream.decodeText(handle.stdout));
    yield* handle.exitCode;
    return Number.parseInt(String.trim(out), 10);
  }));

/** A process host in a directory of its own with the fake java, its observations, and how to reconcile with it. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "process-host-" });
  const java = path.join(root, "java");
  yield* fs.writeFileString(java, fakeJava, { mode: 0o755 });
  const instances = path.join(root, "instances");
  const volumes = path.join(root, "volumes");
  const makeWith = (
    eula: boolean,
    development: Option.Option<DevelopmentGrant> = Option.some(devGrant),
    serverCommand: () => Effect.Effect<ReadonlyArray<string>> = () => Effect.succeed(["-jar", "paper.jar", "--nogui"]),
  ) => Effect.gen(function* () {
    const host = yield* processHost({
      instances,
      volumes,
      api: "http://127.0.0.1:1",
      relays: ["http://127.0.0.1:2"],
      java,
      offlineMode: true,
      eula,
      versions: { paper: ["26.3"], minestom: [] },
      ...(Option.isSome(development) ? { development: development.value } : {}),
      serverCommand,
    });
    const seen: Array<Observed> = [];
    yield* Effect.forkScoped(Stream.runForEach(host.observe, ({ observed }) => Effect.sync(() => void seen.push(observed))));
    return { host, seen };
  });
  const make = makeWith(true);
  const enrolled: Array<{ readonly rekey?: string }> = [];
  const enroll = (options?: { readonly rekey?: string }) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      enrolled.push(options ?? {});
      return { token: `mke_${enrolled.length}`, expiresAt: now + 15 * 60_000 };
    });
  const dir = path.join(instances, "dev", "main");
  const pidOf = Effect.map(fs.readFileString(path.join(dir, "server.pid")).pipe(Effect.option), Option.map((text) => Number.parseInt(String.trim(text), 10)));
  return { fs, path, java, instances, volumes, make, makeWith, enroll, enrolled, dir, pidOf };
});

const running = (generation: number, enroll: boolean) => ({ name: "main", generation, spec, desired: "Running", enroll }) as const;

const services = Layer.mergeAll(BunServices.layer, Digest.layerWebCrypto, FetchHttpClient.layer, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof services>>) =>
  Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(services)));

describe("the JVM system properties of a spec", () => {
  const spec: AssignedSpec = { platform: "minestom", version: "2026.12.07a-26.3", resources: { memoryMiB: 1024 } };

  test("are -D<name>=<value> arguments in the order the spec names them, none without", () => {
    expect(propertyArguments(spec)).toEqual([]);
    expect(propertyArguments({ ...spec, properties: { "minestom.entity-view-distance": "8", "paper.disable-watchdog": "true" } })).toEqual([
      "-Dminestom.entity-view-distance=8",
      "-Dpaper.disable-watchdog=true",
    ]);
  });
});

describe("what a host grants of an instance's development", () => {
  const production = { ...productionEnvironment, MINEKUBE_API: "", MINEKUBE_LOGIN_TOKEN: "" };
  const asked: AssignedSpec = { ...spec, development: { operators: [developer], console: true, loginServer: true } };

  test("an instance that asks nothing runs as production does on a host that is no dev host", () => {
    const { development: _, ...plain } = spec;
    expect(granted({ spec: plain, offlineMode: true, development: Option.none() })).toEqual({
      environment: production, console: false, motd: Option.none(), loginApi: Option.none(), ignored: [],
    });
  });

  test("on a dev host an instance that asks nothing, as a stack's server does, is a development instance with a console, MOTD and no operator", () => {
    const { development: _, ...plain } = spec;
    const grant = granted({ spec: plain, offlineMode: true, development: Option.some(devGrant) });
    expect([grant.environment.MINEKUBE_DEV, grant.environment.MINEKUBE_DEV_OPS, grant.console, grant.motd, grant.loginApi, grant.ignored]).toEqual([
      "1", "", true, Option.some(devGrant.motd), Option.none(), [],
    ]);
  });

  test("a host that is no dev host ignores all of it, and says so", () => {
    const grant = granted({ spec: asked, offlineMode: false, development: Option.none() });
    expect([grant.environment, grant.console, grant.motd, grant.loginApi]).toEqual([production, false, Option.none(), Option.none()]);
    expect(grant.ignored).toHaveLength(1);
  });

  test("a dev host makes operators by the UUID they have on its servers, in offline mode only where this machine alone reaches them", () => {
    expect(granted({ spec: asked, offlineMode: true, development: Option.some(devGrant) }).environment.MINEKUBE_DEV_OPS).toBe(offlineUuid("Alex"));
    expect(granted({ spec: asked, offlineMode: false, development: Option.some({ ...devGrant, loopbackOnly: false }) }).environment.MINEKUBE_DEV_OPS).toBe(developer.id);
    const open = granted({ spec: asked, offlineMode: true, development: Option.some({ ...devGrant, loopbackOnly: false }) });
    expect([open.environment.MINEKUBE_DEV, open.environment.MINEKUBE_DEV_OPS]).toEqual(["1", ""]);
    expect(Array.some(open.ignored, String.startsWith("development.operators"))).toBe(true);
  });

  test("a dev host makes a login server, which gives codes for a name, only where an operator's name is safe", () => {
    const local = { ...devGrant, loginApi: Option.some("http://localhost:4776") };
    expect(granted({ spec: asked, offlineMode: true, development: Option.some(local) }).loginApi).toEqual(Option.some("http://localhost:4776"));
    expect(granted({ spec: asked, offlineMode: false, development: Option.some({ ...local, loopbackOnly: false }) }).loginApi).toEqual(Option.some("http://localhost:4776"));
    const open = granted({ spec: asked, offlineMode: true, development: Option.some({ ...local, loopbackOnly: false }) });
    expect(open.loginApi).toEqual(Option.none());
    expect(Array.filter(open.ignored, String.startsWith("development.loginServer"))).toEqual([
      "development.loginServer: players come through a relay mk dev did not start, which may listen beyond this machine, and in offline mode anyone there may take a name and get its login codes",
    ]);
  });

  test("a dev host grants the console and the MOTD, and the login server only of the API on its machine", () => {
    const local = granted({ spec: asked, offlineMode: true, development: Option.some({ ...devGrant, loginApi: Option.some("http://localhost:4776") }) });
    expect([local.console, local.motd, local.loginApi, local.ignored]).toEqual([true, Option.some("tui-game · login"), Option.some("http://localhost:4776"), []]);
    const remote = granted({ spec: asked, offlineMode: true, development: Option.some(devGrant) });
    expect(remote.loginApi).toEqual(Option.none());
    expect(Array.some(remote.ignored, String.startsWith("development.loginServer"))).toBe(true);
  });
});

describe("the process host", () => {
  test("starts a server with its token, stops it gracefully, starts it again with the token it holds, and leaves only its volume when Gone", () =>
    run(Effect.gen(function* () {
      const { fs, path, make, enroll, enrolled, dir, pidOf, volumes } = yield* fixture;
      const { host, seen } = yield* make;
      const states = () => Array.map(seen, (observed) => observed.state);

      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("no pid file", Effect.map(pidOf, Option.isSome));
      const first = yield* Effect.map(pidOf, Option.getOrThrow);
      yield* expectThat(alive(first), true);
      yield* expectThat(fs.readFileString(path.join(dir, "join.token")), "mke_1");
      yield* expectThat(Effect.map(fs.stat(path.join(dir, "join.token")), (info) => info.mode & 0o777), 0o600);
      yield* eventually("no Running", Effect.sync(() => Array.contains(states(), "Running")));
      // The server is up, as a real one is before it is stopped: its handler for SIGTERM is in place.
      yield* eventually("the server did not say it started", Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes("started")));
      // In the environment its host chose for it.
      yield* expectThat(Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes(`MINEKUBE_DEV=1 MINEKUBE_DEV_OPS=${offlineUuid(developer.name)} MINEKUBE_API= MINEKUBE_LOGIN_TOKEN= `)), true);
      expect(states()).toEqual(["Starting", "Running"]);

      yield* host.reconcile("dev", { ...running(1, false), desired: "Stopped" }, enroll);
      yield* expectThat(alive(first), false);
      yield* expectThat(Effect.map(pidOf, Option.isNone), true);
      yield* eventually("the server did not say it stops", Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes("stopping")));

      // Started again before its token expired: the token it holds, no new one.
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("no pid file again", Effect.map(pidOf, Option.isSome));
      expect(enrolled).toEqual([{}]);

      yield* host.reconcile("dev", { name: "main", generation: 1, desired: "Gone" }, enroll);
      yield* expectThat(fs.exists(dir), false);
      yield* expectThat(fs.exists(path.join(volumes, "dev", "world")), true);
      expect(Array.filter(states(), (state) => state === "Running").length).toBe(2);
    })), 30_000);

  test("a server stopped by Ctrl-C in its host's terminal is stopped, not started again", () =>
    run(Effect.gen(function* () {
      const { fs, path, java, make, enroll, pidOf, dir } = yield* fixture;
      // As the JVM does: its shutdown hooks run, then it exits with 128 and the signal.
      yield* fs.writeFileString(java, "#!/bin/sh\ntrap 'exit 130' INT\necho started\nwhile :; do sleep 0.05; done\n", { mode: 0o755 });
      const { host, seen } = yield* make;
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("no Running", Effect.sync(() => Array.contains(Array.map(seen, (observed) => observed.state), "Running")));
      // Its handler for SIGINT is in place once it says it started.
      yield* eventually("the server did not say it started", Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes("started")));
      const pid = yield* Effect.map(pidOf, Option.getOrThrow);
      process.kill(pid, "SIGINT");
      yield* eventually("not Stopped", Effect.sync(() => Array.contains(Array.map(seen, (observed) => observed.state), "Stopped")));
      // Longer than a crashed server waits before it starts again.
      yield* Effect.sleep("6 seconds");
      yield* expectThat(pidOf, Option.none());
      expect(Array.map(seen, (observed) => observed.state)).toEqual(["Starting", "Running", "Stopped"]);
    })), 30_000);

  test("runs Paper as mk dev's host does: the console's RCON on loopback, its password the developer's alone; another host none", () =>
    run(Effect.gen(function* () {
      const { fs, path, java, instances, volumes, enroll, dir } = yield* fixture;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "process-host-home-" });
      const properties = path.join(volumes, "dev", "world", "server.properties");
      const settings = Effect.map(fs.readFileString(properties), (text) =>
        new Map(Array.map(Array.filter(String.split(text, "\n"), String.includes("=")), (line) => [String.split(line, "=")[0] ?? "", Array.join(Array.drop(String.split(line, "="), 1), "=")] as const)));
      const mode = (file: string) => Effect.map(fs.stat(file), (info) => info.mode & 0o777);
      // The command mkServerCommand makes, with jars of the test's: Paper's download is another test's.
      const hostWith = (dev: boolean) =>
        processHost({
          instances, volumes, api: "http://127.0.0.1:1", relays: ["http://127.0.0.1:2"], java, offlineMode: true, eula: true,
          // A MOTD that would set another key, were it written as it is: the host writes each value on one line.
          versions: { paper: ["26.3"], minestom: [] }, ...(dev ? { development: { ...devGrant, motd: `${devGrant.motd}\nserver-ip=0.0.0.0\\` } } : {}),
          paperServer: () => Effect.succeed({ jar: "paper.jar", repository: "repository", runtime: "runtime.jar" }),
        });
      const started = (times: number) =>
        eventually("the server did not start", Effect.map(fs.readFileString(path.join(dir, "console.log")).pipe(Effect.orElseSucceed(() => "")), (text) => Array.length(String.split(text, "started")) > times));
      const asDev = Effect.scoped(Effect.gen(function* () {
        const host = yield* hostWith(true);
        yield* host.reconcile("dev", running(1, true), enroll);
        yield* started(1);
        const log = yield* fs.readFileString(path.join(dir, "console.log"));
        expect(log).toContain("-jar paper.jar --nogui --add-plugin=runtime.jar");
        const rcon = yield* Effect.flatMap(fs.readFileString(path.join(dir, rconFile)), Schema.decodeEffect(Schema.fromJsonString(InstanceRcon)));
        yield* expectThat(mode(path.join(dir, rconFile)), 0o600);
        yield* expectThat(mode(properties), 0o600);
        const written = yield* settings;
        expect([written.get("enable-rcon"), written.get("rcon.port"), written.get("rcon.password"), written.get("server-ip")]).toEqual(["true", `${rcon.port}`, rcon.password, "127.0.0.1"]);
        expect(written.get("server-port")).not.toBe(`${rcon.port}`);
        expect(rcon.password).toMatch(/^[0-9a-f]{48}$/u);
        expect(written.get("motd")).toBe("tui-game · loginserver-ip=0.0.0.0");
      }));
      // mk daemon --host, no dev host: no console of its own, none left from mk dev's, whatever the spec asks.
      const asDaemon = Effect.scoped(Effect.gen(function* () {
        const host = yield* hostWith(false);
        yield* host.reconcile("dev", running(1, true), enroll);
        yield* started(2);
        yield* expectThat(fs.exists(path.join(dir, rconFile)), false);
        const written = yield* settings;
        expect([written.get("enable-rcon"), written.get("rcon.password")]).toEqual(["false", ""]);
        // Its own MOTD, not the development instance's.
        expect(written.get("motd")).toBe("dev/main");
      }));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home, for the shared libraries.
      yield* Effect.andThen(asDev, asDaemon).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home }))));
    })), 60_000);

  test("stops a server whose output a process it started still holds, its log read for 10 s at most", () =>
    run(Effect.gen(function* () {
      const { fs, path, java, make, enroll, dir } = yield* fixture;
      const grandchild = path.join(dir, "..", "grandchild.pid");
      // A server that starts a process of its own, which keeps its output open after the server is gone. Its console
      // reads a copy of stdin (fd 3), as the fake java does: dash gives a background job /dev/null before its own <&0.
      yield* fs.writeFileString(java, `#!/bin/sh\ntrap 'echo stopping; kill $console 2>/dev/null; exit 0' TERM\nexec 3<&0\nwhile read -r line; do [ "$line" = stop ] && kill -TERM $$; done <&3 >/dev/null 2>&1 &\nconsole=$!\nexec 3<&-\nsleep 60 &\necho $! > "${grandchild}"\necho started\necho 'Done (0.1s)!'\nwhile :; do sleep 0.05; done\n`, { mode: 0o755 });
      const stoppedWithin = yield* Effect.scoped(Effect.gen(function* () {
        const { host } = yield* make;
        yield* host.reconcile("dev", running(1, true), enroll);
        yield* eventually("the server did not say it started", Effect.map(fs.readFileString(path.join(dir, "console.log")).pipe(Effect.orElseSucceed(() => "")), String.includes("started")));
        return yield* Clock.currentTimeMillis;
      }));
      const now = yield* Clock.currentTimeMillis;
      const written = yield* fs.readFileString(grandchild);
      const sleeper = Number.parseInt(String.trim(written), 10);
      yield* Effect.sync(() => process.kill(sleeper, "SIGKILL"));
      expect(now - stoppedWithin).toBeLessThan(20_000);
      // What it said while it stopped is in its log.
      yield* expectThat(Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes("stopping")), true);
    })), 60_000);

  test("kills a server stopped before it said it was ready after 5 s: Paper loading its worlds answers neither stop nor SIGTERM", () =>
    run(Effect.gen(function* () {
      const { fs, path, java, make, enroll, dir, pidOf } = yield* fixture;
      // As Paper while it loads its worlds: it ignores SIGTERM and its console, and never says Done.
      yield* fs.writeFileString(java, "#!/bin/sh\ntrap '' TERM\necho 'Preparing level \"world\"'\nwhile :; do sleep 0.05; done\n", { mode: 0o755 });
      const { pid, since } = yield* Effect.scoped(Effect.gen(function* () {
        const { host } = yield* make;
        yield* host.reconcile("dev", running(1, true), enroll);
        yield* eventually("the server did not start", Effect.map(fs.readFileString(path.join(dir, "console.log")).pipe(Effect.orElseSucceed(() => "")), String.includes("Preparing level")));
        const pid = yield* Effect.map(pidOf, Option.getOrThrow);
        return { pid, since: yield* Clock.currentTimeMillis };
      }));
      const took = (yield* Clock.currentTimeMillis) - since;
      expect(took).toBeGreaterThanOrEqual(4_500);
      expect(took).toBeLessThan(15_000);
      yield* expectThat(alive(pid), false);
    })), 30_000);

  test("a server that crashes starts again with the command made anew, its ports among it", () =>
    run(Effect.gen(function* () {
      const { fs, java, makeWith, enroll } = yield* fixture;
      yield* fs.writeFileString(java, "#!/bin/sh\necho started\nexit 1\n", { mode: 0o755 });
      let made = 0;
      const { host } = yield* makeWith(true, undefined, () => Effect.sync(() => {
        made += 1;
        return ["-jar", "paper.jar", "--nogui"];
      }));
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("not started again", Effect.sync(() => made >= 2));
    })), 30_000);

  test("a dev host makes the login server of its local API one: its token in login.token (mode 600) while it runs, named in its environment", () =>
    run(Effect.gen(function* () {
      const { fs, path, instances, volumes, java, enroll, dir } = yield* fixture;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "process-host-home-" });
      const api = "http://localhost:4776";
      const loginFile = path.join(dir, "login.token");
      const ran = Effect.scoped(Effect.gen(function* () {
        const host = yield* processHost({
          instances, volumes, api, relays: ["http://127.0.0.1:2"], java, offlineMode: true, eula: true,
          versions: { paper: ["26.3"], minestom: [] }, development: { ...devGrant, loginApi: Option.some(api) },
          serverCommand: () => Effect.succeed(["-jar", "paper.jar", "--nogui"]),
        });
        yield* host.reconcile("dev", { ...running(1, true), spec: { ...spec, development: { loginServer: true } } }, enroll);
        yield* eventually("the server did not say it started", Effect.map(fs.readFileString(path.join(dir, "console.log")).pipe(Effect.orElseSucceed(() => "")), String.includes("started")));
        yield* expectThat(Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes(`MINEKUBE_API=${api} MINEKUBE_LOGIN_TOKEN=${loginFile} `)), true);
        yield* expectThat(Effect.map(fs.stat(loginFile), (info) => info.mode & 0o777), 0o600);
        // A JWT of the role login, signed by the local API's key in this home.
        yield* expectThat(Effect.map(fs.readFileString(loginFile), (token) => String.split(token, ".").length), 3);
        yield* host.reconcile("dev", { ...running(1, false), desired: "Stopped" }, enroll);
        // Gone with its server: no token outlives it.
        yield* eventually("the login token outlived its server", Effect.map(fs.exists(loginFile), (there) => !there));
      }));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- the test's own Minekube home, whose key signs the token.
      yield* ran.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MINEKUBE_HOME: home }))));
    })), 30_000);

  test("a host told to run servers as production does runs them so, whatever its own environment says", () =>
    run(Effect.gen(function* () {
      const { fs, path, makeWith, enroll, dir } = yield* fixture;
      // As a developer's shell could have it, which the servers inherit everything else from.
      yield* Effect.acquireRelease(
        // oxlint-disable-next-line effecttsgo/process-env-in-effect -- the servers' processes inherit the real environment, no Config.
        Effect.sync(() => Object.assign(process.env, { MINEKUBE_DEV: "1", MINEKUBE_DEV_OPS: developer })),
        () => Effect.sync(() => {
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- as above.
          delete process.env.MINEKUBE_DEV;
          // oxlint-disable-next-line effecttsgo/process-env-in-effect -- as above.
          delete process.env.MINEKUBE_DEV_OPS;
        }),
      );
      const { host } = yield* makeWith(true, Option.none());
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("the server did not say it started", Effect.map(fs.readFileString(path.join(dir, "console.log")).pipe(Effect.orElseSucceed(() => "")), String.includes("started")));
      yield* expectThat(Effect.map(fs.readFileString(path.join(dir, "console.log")), String.includes("started MINEKUBE_DEV=0 MINEKUBE_DEV_OPS= MINEKUBE_API= MINEKUBE_LOGIN_TOKEN= ")), true);
      yield* host.reconcile("dev", { name: "main", generation: 1, desired: "Gone" }, enroll);
    })), 30_000);

  test("re-keys the key the API has bound when the instance's key file is gone, and holds the token it got", () =>
    run(Effect.gen(function* () {
      const { make, enroll, enrolled, pidOf } = yield* fixture;
      const { host } = yield* make;
      const member = String.repeat("cd", 32);
      yield* host.reconcile("dev", { ...running(1, false), member }, enroll);
      yield* eventually("no pid file", Effect.map(pidOf, Option.isSome));
      expect(enrolled).toEqual([{ rekey: member }]);
      // The API answers the re-key with Changed{enroll:true}: the token it holds is enough.
      yield* host.reconcile("dev", running(1, true), enroll);
      expect(enrolled).toEqual([{ rekey: member }]);
    })), 30_000);

  test("stops the server of an older generation before it reports a newer one Unsupported", () =>
    run(Effect.gen(function* () {
      const { make, enroll, pidOf } = yield* fixture;
      const { host, seen } = yield* make;
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("no pid file", Effect.map(pidOf, Option.isSome));
      const first = yield* Effect.map(pidOf, Option.getOrThrow);
      yield* host.reconcile("dev", { ...running(2, false), spec: { ...spec, version: "1.8.8" } }, enroll);
      yield* expectThat(alive(first), false);
      yield* eventually("no Unsupported", Effect.sync(() => Array.some(seen, (observed) => observed.generation === 2 && observed.reason === "Unsupported")));
    })), 30_000);

  test("fails a Paper server on a host without the EULA accepted, and starts none", () =>
    run(Effect.gen(function* () {
      const { makeWith, enroll, pidOf } = yield* fixture;
      const { host, seen } = yield* makeWith(false);
      yield* host.reconcile("dev", running(1, true), enroll);
      yield* eventually("no Failed", Effect.sync(() => Array.some(seen, (observed) => observed.state === "Failed")));
      expect(seen).toEqual([{ name: "main", generation: 1, state: "Failed", reason: "EulaNotAccepted" }]);
      yield* expectThat(Effect.map(pidOf, Option.isNone), true);
    })), 30_000);

  test("leaves a newer generation alone for a removal of an older one", () =>
    run(Effect.gen(function* () {
      const { fs, make, enroll, dir, pidOf } = yield* fixture;
      const { host } = yield* make;
      yield* host.reconcile("dev", running(2, true), enroll);
      yield* eventually("no pid file", Effect.map(pidOf, Option.isSome));
      yield* host.reconcile("dev", { name: "main", generation: 1, desired: "Gone" }, enroll);
      yield* expectThat(fs.exists(dir), true);
      yield* expectThat(Effect.flatMap(Effect.map(pidOf, Option.getOrThrow), alive), true);
    })), 30_000);

  test("stops the server a killed host left, once it knows it for the instance's java, and leaves another process of a stale pid alone", () =>
    run(Effect.gen(function* () {
      const { fs, path, java, make, enroll, dir, pidOf } = yield* fixture;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, "instance.json"), `{"generation":1}\n`);

      // A server of the instance still runs, its host gone.
      const left = yield* background(`"${java}" ${instanceMarker(dir)} -jar paper.jar`);
      yield* fs.writeFileString(path.join(dir, "server.pid"), `${left}\n`);
      yield* expectThat(alive(left), true);
      const first = yield* make;
      yield* first.host.reconcile("dev", running(1, true), enroll);
      yield* expectThat(alive(left), false);
      yield* eventually("no new server", Effect.map(pidOf, (pid) => Option.isSome(pid) && pid.value !== left));
      yield* first.host.reconcile("dev", { name: "main", generation: 1, desired: "Gone" }, enroll);

      // The pid file names a process that is no server of it now.
      const other = yield* background("sleep 30");
      yield* Effect.addFinalizer(() => Effect.ignore(Effect.try({ try: () => process.kill(other, "SIGKILL"), catch: () => "gone" })));
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(path.join(dir, "instance.json"), `{"generation":1}\n`);
      yield* fs.writeFileString(path.join(dir, "server.pid"), `${other}\n`);
      yield* first.host.reconcile("dev", running(1, true), enroll);
      yield* expectThat(alive(other), true);
      yield* eventually("no new server", Effect.map(pidOf, (pid) => Option.isSome(pid) && pid.value !== other));
    })), 30_000);

  test("one host at a time holds a home's instances, in this process as in any other", () =>
    run(Effect.gen(function* () {
      const { fs, path, instances } = yield* fixture;
      const held = yield* Scope.make();
      yield* holdInstances(instances).pipe(Scope.provide(held));
      yield* expectThat(fs.readFileString(path.join(instances, ".host.pid")), `${process.pid}\n`);
      yield* expectThat(instancesHolder(instances), Option.some({ pid: process.pid, dev: false }));
      const second = yield* Effect.flip(Effect.scoped(holdInstances(instances)));
      expect(second.message).toContain(`Another host runs the instances in ${instances} (process ${process.pid})`);
      yield* Scope.close(held, Exit.void);
      yield* expectThat(fs.exists(path.join(instances, ".host.pid")), false);
      yield* Effect.scoped(holdInstances(instances));
      // A dev host says so, for another mk dev to tell what the instances get.
      yield* Effect.scoped(Effect.gen(function* () {
        yield* holdInstances(instances, "dev");
        yield* expectThat(instancesHolder(instances), Option.some({ pid: process.pid, dev: true }));
        const third = yield* Effect.flip(Effect.scoped(holdInstances(instances)));
        expect(third.message).toContain(`(process ${process.pid})`);
      }));
    })), 30_000);

  test("of hosts that race for the lock, exactly one takes it, and a host killed outright leaves it to the next", () =>
    run(Effect.gen(function* () {
      const { fs, path, instances } = yield* fixture;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // A host that takes the lock at a moment all share, says whether it got it, and holds it for a while: longer
      // than all of them take to start.
      const scripts = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".host-e2e-lock-" });
      const script = path.join(scripts, "race.ts");
      yield* fs.writeFileString(script, `import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { holdInstances } from "${path.join(import.meta.dir, "host.ts")}";
const [instances = "", at = "0", seconds = "8"] = process.argv.slice(2);
await Bun.sleep(Math.max(0, Number(at) - Date.now()));
await Effect.runPromise(Effect.scoped(holdInstances(instances).pipe(
  Effect.andThen(Effect.sync(() => console.log("held"))),
  Effect.andThen(Effect.sleep(\`\${seconds} seconds\`)),
  Effect.catch((error) => Effect.sync(() => console.log(error._tag === "HostRunning" ? "refused" : \`failed: \${error.message}\`))),
)).pipe(Effect.provide(BunServices.layer)));
`);
      const host = (at: number, seconds: number) => spawner.spawn(ChildProcess.make(process.execPath, [script, instances, `${at}`, `${seconds}`], { stdin: "ignore", detached: false }));
      for (let round = 0; round < 3; round++) {
        const at = (yield* Clock.currentTimeMillis) + 4000;
        const answers = yield* Effect.forEach(Array.range(1, 6), () =>
          Effect.scoped(Effect.gen(function* () {
            const handle = yield* host(at, 8);
            const out = yield* Stream.mkString(Stream.decodeText(handle.stdout));
            yield* handle.exitCode;
            return String.trim(out);
          })), { concurrency: "unbounded" });
        expect(Array.sort(answers, Order.String)).toEqual(["held", "refused", "refused", "refused", "refused", "refused"]);
      }

      // A host killed outright: its lock ends with it.
      yield* Effect.scoped(Effect.gen(function* () {
        const handle = yield* host(0, 600);
        yield* eventually("the host did not take the lock", Effect.map(fs.readFileString(path.join(instances, ".host.pid")).pipe(Effect.orElseSucceed(() => "")), (text) => String.trim(text) === `${handle.pid}`));
        yield* handle.kill({ killSignal: "SIGKILL" });
        yield* handle.exitCode.pipe(Effect.ignore);
      }));
      yield* Effect.scoped(holdInstances(instances));
    })), 120_000);
});
