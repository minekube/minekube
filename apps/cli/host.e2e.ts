/**
 * A server's journey on this machine, as a developer sees it: `mk dev` in a project whose stack declares a server
 * ensures it (stopped) at the local API and runs the process host; a real client's login through the local
 * relay wakes it, held until it is Ready, and joins its world; empty, it goes to sleep by itself (`sleepWhenEmpty`);
 * a second login wakes it with the same world and the same key. Everything goes through the API, as remote.
 *
 * Run with `bun run test:e2e:host` from the repo root, in the dev slot MINEKUBE_DEV_SLOT names. Local only: it needs
 * Java 25 and cargo, and it starts a Minecraft server and a client.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import type { Managed } from "@minekube/network/Instances";
import { devAddresses, devDirectoriesIn } from "@minekube/alchemy/DevSlot";
import { describe, expect, test } from "bun:test";
import { Array, Clock, Console, Effect, FileSystem, Layer, Option, Order, Path, Random, Schedule, Schema, String } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { ChildProcess } from "effect/process";
import { Api } from "./api.ts";
import * as Daemon from "./daemon.ts";
import { home } from "./installation.ts";
import { keyIdOf, managerClient, spawnLogged } from "./minekube-api.ts";

const cli = `${import.meta.dir}/cli.ts`;
const name = "sleepy";
const gameFile = "src/game.ts";

/** The project's stack: a network, and `sleepy`, a Paper instance with a volume of its own that the network's entry leads to and a login wakes. */
const stack = (network: string) => `import * as Minekube from "@minekube/alchemy";
import { Paper } from "@minekube/paper";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import Game from "./src/game.ts";

export default Alchemy.Stack(
  "host-e2e",
  { providers: Minekube.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const network = yield* Minekube.Network("Network", { name: "${network}" });
    const server = yield* Minekube.Instance("${name}", {
      network,
      spec: Paper.spec({ memoryMiB: 1536, volumes: { "/data": { name: "world", sizeMiB: 2048 } } }),
      initially: "Stopped",
    });
    yield* Minekube.Route("Entry", { network: network.name, hostname: "@", to: server });
    yield* Minekube.Deployment("Deploy", { bundles: [yield* Game], network, on: [server] });
  }),
);
`;

/** The game at `version`, which says so when it starts, and sleeps after 10 s without players. */
const game = (version: string) => `import * as Minekube from "@minekube/alchemy";
import { Instances, PaperServer, sleepWhenEmpty } from "@minekube/paper";
import { ServerHost } from "alchemy/Runtime/ServerHost";
import { Effect } from "effect";

const program = Effect.gen(function* () {
  const host = yield* ServerHost;
  yield* host.run(Effect.scoped(Effect.gen(function* () {
    yield* PaperServer;
    yield* Effect.log("The game of ${name} runs ${version}");
    yield* Effect.forkScoped(sleepWhenEmpty("10 seconds").pipe(Effect.provide(Instances.layerSelf)));
    return yield* Effect.never;
  })));
});

export default class Sleepy extends Minekube.Paper.Bundle<Sleepy>()("sleepy", { main: import.meta.url }, program) {}
`;

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms for up to `seconds`, failing with what it waited for. */
const until = <A, E, R>(waitingFor: string, seconds: number, check: Effect.Effect<Option.Option<A>, E, R>) =>
  check.pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.fail(NotYet.make({ waitingFor })), onSome: Effect.succeed })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

const seconds = (millis: number) => `${(millis / 1000).toFixed(1)} s`;

describe("a stack's server on this machine", () => {
  test("mk dev runs it; a login wakes it, it sleeps when empty, and wakes again with its world and key", () =>
    Effect.runPromise(Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* home;
      const directories = yield* devDirectoriesIn(root);
      const addresses = yield* devAddresses;
      const logs = path.join(root, "host-e2e");
      yield* fs.makeDirectory(logs, { recursive: true });

      const api = `http://localhost:${addresses.api}`;
      const client = yield* managerClient(api);
      const network = "host-e2e";
      const managed = Effect.map(client.instances.list({ params: { network }, query: {} }), ({ instances }) =>
        Array.findFirst(instances, (record): record is Managed => record._tag === "Managed" && record.name === name));
      const stopped = Option.filter((record: Managed) => record.phase === "Stopped");
      const data = path.join(directories.volumes, network, "world");

      // The project, beside the fixtures, whose node_modules it shares: it resolves @minekube/alchemy and @minekube/paper as one from `mk init` does.
      const fixtures = path.join(import.meta.dir, "../../packages/sdk/alchemy/test/projects");
      const project = yield* fs.makeTempDirectoryScoped({ directory: fixtures, prefix: ".host-e2e-" });
      yield* fs.symlink(path.join(fixtures, "paper/node_modules"), path.join(project, "node_modules"));
      yield* fs.writeFileString(path.join(project, "package.json"), '{ "name": "host-e2e", "private": true, "type": "module" }\n');
      yield* fs.makeDirectory(path.join(project, "src"));
      yield* fs.writeFileString(path.join(project, "alchemy.run.ts"), stack(network));
      yield* fs.writeFileString(path.join(project, gameFile), game("v1"));
      const devLog = path.join(logs, "dev.log");

      // A clean start: no volume from a run before.
      yield* fs.remove(data, { recursive: true, force: true });

      // mk dev, with no setup of the developer's: it starts the local API and the relay, grants the process host to the
      // network, runs the host and applies the stack, which ensures the server, stopped.
      yield* spawnLogged("mk dev", ChildProcess.make(process.execPath, [cli, "dev", ".", "--accept-eula"], { cwd: project, stdin: "ignore", env: { PORTLESS: "0" }, extendEnv: true }), devLog);
      // The API is not up yet at first: that is not an answer. A server of a run before is asleep again first, as the
      // stack creates it asleep (`initially`) only once; the server is deleted when the test is over, whatever it was.
      const existing = yield* until(`${name} ensured`, 600, managed.pipe(Effect.orElseSucceed(() => Option.none<Managed>())));
      yield* Effect.addFinalizer(() => client.instances.delete({ params: { network, ref: name }, query: {} }).pipe(Effect.ignore));
      if (existing.desired === "Running") yield* client.instances.set({ params: { network, ref: name }, payload: { desired: "Stopped" } });
      yield* until(`${name} Stopped`, 600, Effect.map(managed, stopped));
      const devLogText = yield* fs.readFileString(devLog);
      expect(devLogText).not.toContain("Warning");

      // The daemon's HttpClient reaches only the daemon: its client is made with it, the rest with the plain one.
      const daemonContext = yield* Layer.build(daemon);
      const daemonApi = yield* HttpApiClient.make(Api).pipe(Effect.provideContext(daemonContext));
      const consoleLog = path.join(directories.instances, network, name, "console.log");
      const joins = Effect.map(fs.readFileString(consoleLog).pipe(Effect.orElseSucceed(() => "")), (log) => String.split(log, "Sleeper joined the game").length - 1);
      const keyFile = path.join(data, "plugins/Minekube/instance.key");
      // The world: a marker the test leaves in it, and the player's data the server saved there.
      const marker = path.join(data, "world/host-e2e.marker");
      const identity = Effect.gen(function* () {
        const key = yield* Effect.flatMap(fs.readFileString(keyFile), keyIdOf);
        const world = yield* fs.readFileString(marker);
        const players = yield* fs.readDirectory(path.join(data, "world/players/data"));
        return { key, world, players: Array.sort(players, Order.String) };
      });

      /** Logs the player in through the relay while the instance sleeps, and the time until it joined the world. */
      const login = (joined: number) =>
        Effect.gen(function* () {
          const before = yield* managed;
          expect(Option.isSome(stopped(before))).toBe(true);
          const started = yield* Clock.currentTimeMillis;
          yield* daemonApi.clients.create({ payload: { name: "Sleeper", server: `${network}.localhost:${addresses.relay}`, bundles: {} } });
          yield* until("Sleeper in the world", 300, Effect.map(joins, (count) => (count > joined ? Option.some(count) : Option.none())));
          const now = yield* Clock.currentTimeMillis;
          return now - started;
        });
      const leave = daemonApi.clients.remove({ params: { name: "Sleeper" } }).pipe(Effect.ignore);
      yield* Effect.addFinalizer(() => leave);
      yield* leave;

      const firstJoin = yield* login(0);
      // What mk dev's host granted of it: its project as MOTD (no branch: a detached HEAD or none), and the console's
      // RCON on loopback.
      const properties = yield* fs.readFileString(path.join(data, "server.properties"));
      expect(properties).toContain(`motd=${path.basename(project)}`);
      expect(properties).toContain("enable-rcon=true\n");
      expect(properties).toContain("server-ip=127.0.0.1\n");
      const random = yield* Random.nextIntBetween(0, 2 ** 40);
      yield* fs.writeFileString(marker, random.toString(36));
      const consoleText = fs.readFileString(consoleLog).pipe(Effect.orElseSucceed(() => ""));
      const started = yield* consoleText;
      expect(started).toContain(`The game of ${name} runs v1`);

      // A save deploys the new build, and the running instance swaps it in, the player on it.
      const saved = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(path.join(project, gameFile), game("v2"));
      yield* until("the instance to swap in v2", 120, Effect.map(consoleText, (text) => (String.includes(`The game of ${name} runs v2`)(text) ? Option.some(true) : Option.none())));
      const swappedAt = yield* Clock.currentTimeMillis;
      const swapped = swappedAt - saved;
      yield* leave;
      const left = yield* Clock.currentTimeMillis;
      yield* until(`${name} asleep`, 180, Effect.map(managed, stopped));
      const slept = yield* Clock.currentTimeMillis;
      const asleep = slept - left;
      const first = yield* identity;
      expect(first.players.length).toBe(1);

      const secondJoin = yield* login(1);
      const second = yield* identity;
      expect(second).toEqual(first);
      yield* leave;
      yield* Console.log(`Login to joined: ${seconds(firstJoin)}; save to swapped: ${seconds(swapped)}; empty to Stopped: ${seconds(asleep)}; login to joined again: ${seconds(secondJoin)}`);

      yield* client.instances.delete({ params: { network, ref: name }, query: {} });
      yield* until(`${name} deleted`, 120, Effect.map(managed, (record) => (Option.isNone(record) ? Option.some(true) : Option.none())));
    }).pipe(Effect.scoped, Effect.provide([FetchHttpClient.layer, Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)), BunServices.layer]))), 1_200_000);
});
