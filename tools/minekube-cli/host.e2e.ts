/**
 * A fixed instance's journey on this machine, as a developer sees it: `mk dev` in a project with an `instances` entry
 * ensures the instance (stopped) at the local API and runs the process host; a real client's login through the local
 * relay wakes it, held until it is Ready, and joins its world; empty, it goes to sleep by itself (`sleepWhenEmpty`);
 * a second login wakes it with the same world and the same key. Everything goes through the API, as remote.
 *
 * Run with `bun run test:e2e:host` from the repo root, in the dev slot MINEKUBE_DEV_SLOT names. Local only: it needs
 * Java 25 and cargo, and it starts a Minecraft server and a client.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import type { Managed } from "@minekube/network/Instances";
import { devAddresses, devDirectoriesIn, devNetworkName } from "@minekube/vite/DevSlot";
import { describe, expect, test } from "bun:test";
import { Array, Clock, Console, Effect, Exit, FileSystem, Layer, Option, Order, Path, Random, Schedule, Schema, Scope, String } from "effect";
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

/** The project: a Paper bundle that sleeps when empty, deployed to the instance its target picks, which is the entry. */
const config = `import { minekube } from "@minekube/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    minekube({
      bundles: { ${name}: { platform: "paper", entry: "game.ts" } },
      paper: { version: "26.3" },
      instances: {
        ${name}: {
          platform: "paper",
          resources: { memoryMiB: 1536 },
          volumes: { "/data": { name: "${name}", sizeMiB: 2048 } },
          labels: { "minekube.com/entry": "true" },
        },
      },
    }),
  ],
});
`;

/** The game at `version`, which says so when it starts, and sleeps after 10 s without players. */
const game = (version: string) => `import { Instances, Paper, sleepWhenEmpty } from "@minekube/paper";
import { Effect } from "effect";

export default Paper.make(Effect.gen(function* () {
  yield* Effect.log("The game of ${name} runs ${version}");
  yield* Effect.forkScoped(sleepWhenEmpty("10 seconds").pipe(Effect.provide(Instances.layerSelf)));
}));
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

describe("a fixed instance on this machine", () => {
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
      const network = devNetworkName;
      const managed = Effect.map(client.instances.list({ params: { network }, query: {} }), ({ instances }) =>
        Array.findFirst(instances, (record): record is Managed => record._tag === "Managed" && record.name === name));
      const stopped = Option.filter((record: Managed) => record.phase === "Stopped");
      const data = path.join(directories.volumes, network, name);

      // The project, in the CLI's package so it resolves @minekube/vite and @minekube/paper as one from `mk init` does.
      const project = yield* fs.makeTempDirectoryScoped({ directory: import.meta.dir, prefix: ".host-e2e-" });
      yield* fs.writeFileString(path.join(project, "vite.config.ts"), config);
      yield* fs.writeFileString(path.join(project, "game.ts"), game("v1"));
      const devLog = path.join(logs, "dev.log");

      /**
       * mk dev, with no setup of the developer's: it starts the local API and the relay, grants the process host, runs
       * it and ensures the instance, stopped. Answers whether it created the instance, rather than found one.
       */
      const dev = Effect.gen(function* () {
        yield* fs.remove(devLog, { force: true });
        yield* spawnLogged("mk dev", ChildProcess.make(process.execPath, [cli, "dev", ".", "--accept-eula"], { cwd: project, stdin: "ignore", env: { PORTLESS: "0" }, extendEnv: true }), devLog);
        const log = yield* until("mk dev to ensure the instance", 300, Effect.map(fs.readFileString(devLog).pipe(Effect.orElseSucceed(() => "")), (text) =>
          String.includes("again on every save")(text) ? Option.some(text) : Option.none()));
        return String.includes("created, asleep until a player joins")(log);
      });

      // A clean start: no instance of the name from a run before, no volume of it.
      yield* fs.remove(data, { recursive: true, force: true });
      const earlier = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(earlier, Exit.void));
      if (!(yield* Effect.provideService(dev, Scope.Scope, earlier))) {
        yield* client.instances.delete({ params: { network, ref: name }, query: {} });
        yield* until(`${name} from a run before gone`, 120, Effect.map(managed, (record) => (Option.isNone(record) ? Option.some(true) : Option.none())));
        yield* Scope.close(earlier, Exit.void);
        yield* fs.remove(data, { recursive: true, force: true });
        const created = yield* dev;
        expect(created).toBe(true);
      }
      const devLogText = yield* fs.readFileString(devLog);
      expect(devLogText).not.toContain("Warning");
      yield* until(`${name} Stopped`, 60, Effect.map(managed, stopped));
      // A development instance, as mk dev asks for it: a console.
      const asked = yield* Effect.map(managed, Option.map((record) => record.spec.development));
      expect(Option.map(asked, (development) => development?.console)).toEqual(Option.some(true));
      // Its bundle reaches it as a deployed server's: mk dev deploys each build to the project's fixed instances.
      const deployed = Effect.map(fs.readFileString(devLog), (text) => String.split(text, `Deployed ${name} to ${name}`).length - 1);
      yield* until("mk dev to deploy the game", 120, Effect.map(deployed, (count) => (count > 0 ? Option.some(count) : Option.none())));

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
          yield* daemonApi.clients.create({ payload: { name: "Sleeper", server: `localhost:${addresses.relay}`, bundles: {} } });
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
      expect(properties).toContain(`motd=${path.basename(project)}\n`);
      expect(properties).toContain("enable-rcon=true\n");
      expect(properties).toContain("server-ip=127.0.0.1\n");
      const random = yield* Random.nextIntBetween(0, 2 ** 40);
      yield* fs.writeFileString(marker, random.toString(36));
      const consoleText = fs.readFileString(consoleLog).pipe(Effect.orElseSucceed(() => ""));
      const started = yield* consoleText;
      expect(started).toContain(`The game of ${name} runs v1`);

      // A save deploys the new build, and the running instance swaps it in, the player on it.
      const saved = yield* Clock.currentTimeMillis;
      yield* fs.writeFileString(path.join(project, "game.ts"), game("v2"));
      yield* until("the instance to swap in v2", 120, Effect.map(consoleText, (text) => (String.includes(`The game of ${name} runs v2`)(text) ? Option.some(true) : Option.none())));
      const swappedAt = yield* Clock.currentTimeMillis;
      const swapped = swappedAt - saved;
      const deploys = yield* deployed;
      expect(deploys).toBe(2);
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
