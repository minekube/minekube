// The lobby network from a player's view: a real Minecraft client joins the dev network
// (`mk server --network`: Velocity in front of `lobby` and `arena`) and plays it the way a player
// would, by typing commands. Halfway, the network bundle is swapped for a new revision while the client
// stays connected, and a backend kicks the player. The client runs in a Minekube daemon started for the
// test, used through its API like `mk client` does. Run with `bun run test:e2e` from the repo root.
// Local only: it needs the dev network and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { buildBundle, buildNetwork, defaultNetwork, installNetwork } from "@minekube/cli/dev";
import { gradleProperties } from "@minekube/cli/properties";
import { rcon } from "@minekube/cli/rcon";
import { network, readProperties } from "@minekube/cli/server";
import { describe, expect, test } from "bun:test";
import { Console, Data, Effect, FileSystem, Layer, Path, Schedule } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Data.TaggedError("NotYet")<{ readonly waitingFor: string }> {}

const id = "lobby-network";
const player = "NetBot";

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds = 30) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => new NotYet({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4 }),
  );

/**
 * Plays the network with a client of Minecraft `version`. The client the daemon starts is the one the
 * Fabric runtime is built for, so today this is the pinned version; other versions are a matrix away.
 */
const plays = (version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const started = Date.now();
    const root = yield* defaultNetwork;
    const proxy = path.join(root, network.proxy.name);
    const proxyLog = path.join(proxy, "logs/latest.log");
    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const servers = Object.fromEntries(yield* Effect.forEach(network.servers, (server) =>
      Effect.map(readProperties(path.join(root, server.name)), (properties) =>
        [server.name, { host: "127.0.0.1", port: server.rconPort, password: properties.get("rcon.password") ?? "" }] as const)));
    /** The backend the player is on, by asking each over RCON whom it has. */
    const playingOn = Effect.map(
      Effect.forEach(Object.entries(servers), ([name, target]) => Effect.map(rcon(target, "list"), (reply) => reply.includes(player) ? name : undefined)),
      (names) => names.find((name) => name !== undefined),
    );
    const on = (server: string) => until(`${player} on ${server}`, Effect.map(playingOn, (name) => name === server ? name : undefined));

    // Revision one, installed as `mk dev` does.
    const project = import.meta.dir;
    const first = yield* buildNetwork(project);
    const revision = (bundle: string) => new Bun.CryptoHasher("sha256").update(bundle).digest("hex").slice(0, 8);
    const proxyLogStart = (yield* read(proxyLog)).length;
    yield* installNetwork(proxy, id, first);
    yield* until("revision one", Effect.map(read(proxyLog), (log) => log.includes(`${id} (${revision(first)})`) || undefined));

    // A real client joins through Velocity and lands in the lobby.
    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${network.proxy.port}`, bundles: {} } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const clientLog = path.join(client.directory, "logs/latest.log");
    yield* on("lobby").pipe(Effect.timeout("3 minutes"));
    const clientVersion = (yield* read(clientLog)).match(/Minecraft (\d[\w.-]*)/)?.[1];

    // Each step is a client bundle that types one command, as the player would.
    let steps = 0;
    const type = Effect.fn("type")(function* (command: string) {
      const entry = path.join(project, ".minekube", "command.ts");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.writeFileString(entry, `import { run } from "../client/command.ts";\nexport default run(${JSON.stringify(command)});\n`);
      const bundle = yield* buildBundle(project, entry, "@minekube/client/prelude");
      yield* api.bundles.install({ params: { name: player, bundle: "command" }, payload: `${bundle}\n// step ${++steps}\n` });
    });
    const chat = (text: string) => until(`chat: ${text}`, Effect.map(read(clientLog), (log) => log.includes(`[CHAT] ${text}`) || undefined));

    yield* type("server arena");
    yield* on("arena");
    yield* type("lobby");
    yield* chat("Sending you to the lobby.");
    yield* on("lobby");

    // A backend kicks the player; the network catches it and sends them back to the lobby.
    yield* type("server arena");
    yield* on("arena");
    yield* rcon(servers.arena, `kick ${player} Closing the arena`);
    yield* chat("arena kicked you (Closing the arena). You are back in the lobby.");
    yield* on("lobby");
    // Only the network's own word on it: Velocity adds none of its own.
    const velocitySaid = (yield* read(clientLog)).includes("[CHAT] You were kicked from arena");

    // Revision two changes what `/lobby` says. It is swapped in while the player stays connected.
    const second = first.replace("Sending you to the lobby.", "Back to the lobby you go.");
    expect(second).not.toBe(first);
    const beforeSwap = (yield* read(proxyLog)).length;
    const swapStarted = Date.now();
    yield* installNetwork(proxy, id, second);
    yield* until("revision two", Effect.map(read(proxyLog), (log) => log.slice(beforeSwap).includes(`Reloaded ${id} (${revision(second)})`) || undefined));
    const swapped = Date.now() - swapStarted;
    yield* chat(`[network] Reloaded ${id} (${revision(second)})`);

    yield* type("server arena");
    yield* on("arena");
    const asked = Date.now();
    yield* type("lobby");
    yield* chat("Back to the lobby you go.");
    const answered = Date.now() - asked;
    yield* on("lobby");

    // One connection the whole time: the client connected once and the proxy never saw it leave.
    const clientLines = (yield* read(clientLog)).split("\n");
    const proxyLines = (yield* read(proxyLog)).slice(proxyLogStart).split("\n");
    const connects = clientLines.filter((line) => line.includes(`Connecting to localhost, ${network.proxy.port}`)).length;
    const leaves = proxyLines.filter((line) => line.includes(`[connected player] ${player} `) && line.includes("has disconnected")).length;
    const state = yield* api.clients.get({ params: { name: player } });
    yield* Console.log(`client ${clientVersion}: swap logged ${swapped} ms after install, new /lobby answered in ${answered} ms, ${connects} connection, ${leaves} disconnects, ${steps} commands`);
    yield* Effect.sync(() => {
      expect(clientVersion).toBe(version);
      expect(connects).toBe(1);
      expect(leaves).toBe(0);
      expect(velocitySaid).toBe(false);
      expect(state.state).toBe("running");
    });

    // The network's own recording saw both /lobby runs and the kick, across both revisions.
    const recordings = path.join(proxy, "plugins/minekube-network/recordings", id);
    const updates: Array<string> = [];
    for (const name of (yield* fs.readDirectory(recordings)).sort()) {
      for (const line of (yield* fs.readFileString(path.join(recordings, name))).split("\n")) {
        if (line.includes(`"_tag":"Update"`) && JSON.parse(line).at >= started) updates.push(JSON.parse(line).message._tag);
      }
    }
    yield* Effect.sync(() => {
      expect(updates).toContain("AskedForLobby");
      expect(updates).toContain("Kicked");
    });
  }).pipe(Effect.scoped);

describe("the lobby network", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { minecraftVersion: pinned } = yield* gradleProperties("fabric-runtime", ["minecraftVersion"]);
    const run = Effect.runPromiseWith(yield* Effect.context<BunServices.BunServices>());
    for (const version of [pinned]) {
      test(`a ${version} client keeps its connection through /lobby, a hot swap and a kick`, () =>
        run(plays(version).pipe(Effect.provide(daemon))), 600_000);
    }
  }).pipe(Effect.provide(BunServices.layer))));
