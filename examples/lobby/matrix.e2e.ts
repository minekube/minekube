// The lobby with every client version the proxy serves: the official client of each protocol
// breakpoint Velocity lists, installed as a launcher does, joins the dev network (`mk server --network`,
// whose 26.3 backends run ViaVersion and ViaBackwards) and must land in the lobby, get `/lobby`'s answer
// and survive a kick back into the lobby, on one connection. One client at a time, each in its own window.
// Run with `bun run test:matrix` from the repo root; `MINEKUBE_CLIENT_VERSIONS=1.21.4,26.3` picks versions.
// Local only: it needs the dev network, Java 25 and a few GB of client downloads on the first run.
//
// A client as Mojang ships it runs no bundles, so it cannot type: the driver bundle
// (`test/driver/proxy/velocity.ts`) runs each command as the player on the proxy. The pinned version
// typing for itself is `lobby.e2e.ts`.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultNetwork, installProxyBundle } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { rcon } from "@minekube/cli/rcon";
import { devNetwork, readProperties } from "@minekube/cli/server";
import { afterAll, expect, test } from "bun:test";
import { lobbyBundle } from "./test/bundle.ts";
import { Array, Clock, Config, Console, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}
class Left extends Schema.TaggedError<Left, { readonly brand: unique symbol }>()("Left", { line: Schema.String }) {}
const isNotYet = Schema.is(NotYet);

/** One Minecraft release per protocol Velocity 4.3.1 lists from 1.20.5 on, the oldest of each. */
const breakpoints = ["1.20.6", "1.21", "1.21.2", "1.21.4", "1.21.5", "1.21.6", "1.21.7", "1.21.9", "1.21.11", "26.1", "26.2", "26.3"];
const versions = Effect.runSync(Config.String("MINEKUBE_CLIENT_VERSIONS").pipe(
  Config.map((list) => Array.map(String.split(list, ","), String.trim)),
  Config.withDefault(breakpoints),
));
/**
 * Versions known not to play, with why. The test expects them to fail, so it turns red once they play and
 * the entry can go. 1.21.2 (protocol 768): the lobby kicks the client for an "Invalid move player packet"
 * a second after it joins, with ViaVersion 5.12.3 and 5.12.4-SNAPSHOT alike; 1.21 and 1.21.4, on either
 * side of it, play. Reported upstream as https://github.com/ViaVersion/ViaBackwards/issues/1392 (open). ViaVersion on the proxy instead, tried once, turned it away with "Outdated client! Please use 26.3".
 */
const broken: Readonly<Record<string, string>> = { "1.21.2": "ViaVersion: invalid move player packet" };

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`; other failures end the wait. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds = 60) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => NotYet.make({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: isNotYet }),
  );

/** The lobby bundle and the driver, installed on the proxy once for all versions, as `mk dev` does. */
const setup = Effect.runSync(Effect.cached(Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* defaultNetwork;
  const network = yield* devNetwork;
  const proxy = path.join(root, network.proxy.name);
  const lobby = yield* lobbyBundle(import.meta.dir);
  yield* installProxyBundle(proxy, "lobby", lobby);
  const driver = yield* Vite.bundle({ root: path.join(import.meta.dir, "test/driver"), entry: "proxy/velocity.ts", prelude: Vite.preludes.velocity });
  yield* installProxyBundle(proxy, "matrix-driver", driver);
  return proxy;
})));

const plays = (version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const proxy = yield* setup;
    const root = yield* defaultNetwork;
    const network = yield* devNetwork;
    const proxyLog = path.join(proxy, "logs/latest.log");
    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const found = Array.findFirst(network.servers, (server) => server.name === "arena");
    if (Option.isNone(found)) return yield* Effect.die(new Error("The dev network has no arena"));
    const arena = found.value;
    const arenaRcon = { host: "127.0.0.1", port: arena.rconPort, password: (yield* readProperties(path.join(root, arena.name))).get("rcon.password") ?? "" };
    const player = `V${String.replaceAll(version, ".", "_")}`;
    const offset = yield* Effect.map(read(proxyLog), String.length);
    const proxyLines = Effect.map(read(proxyLog), (log) => String.split(String.slice(log, offset), "\n"));
    const left = (line: string) => String.includes(line, `[connected player] ${player} `) && String.includes(line, "has disconnected");
    /** Waits for the player's `arrival`th server, and fails at once when the proxy saw the player leave. */
    const arrived = (server: string, arrival: number, seconds?: number) =>
      until(`${player} on ${server} (${arrival})`, Effect.flatMap(proxyLines, (lines) => {
        const gone = Array.findFirst(lines, left);
        return Option.isNone(gone)
          ? Effect.succeed(Option.getOrUndefined(Array.findFirst(lines, String.includes(`[matrix-driver] ${player} arrived on ${server} (${arrival}) `))))
          : Effect.fail(Left.make({ line: gone.value }));
      }), seconds);

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const started = yield* Clock.currentTimeMillis;
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${network.proxy.port}`, minecraft: version } });
    // One client at a time: the next version starts only once the proxy saw this one leave.
    yield* Effect.addFinalizer(() =>
      api.clients.remove({ params: { name: player } }).pipe(
        Effect.andThen(until(`${player} gone`, Effect.map(proxyLines, (lines) => Array.some(lines, left) || undefined), 30)),
        Effect.ignore,
      ));
    const clientLog = path.join(client.directory, "logs/latest.log");
    const chat = (text: string) => until(`chat: ${text}`, Effect.map(read(clientLog), (log) => String.includes(log, `[CHAT] ${text}`) || undefined));

    // The first run of a version downloads it; booting takes the better part of a minute.
    const landed = yield* arrived("lobby", 1, 600);
    const joined = (yield* Clock.currentTimeMillis) - started;
    const spoken = String.match(landed, /speaking protocol (\d+) \(([^)]*)\)/);
    const protocol = Option.getOrUndefined(Option.flatMap(spoken, (match) => Option.fromUndefinedOr(match[1])));
    const supported = Option.match(Option.flatMap(spoken, (match) => Option.fromUndefinedOr(match[2])), {
      onNone: () => [],
      onSome: String.split(", "),
    });
    yield* arrived("arena", 2);
    yield* chat("Sending you to the lobby.");
    yield* arrived("lobby", 3);
    yield* arrived("arena", 4);
    yield* rcon(arenaRcon, `kick ${player} Closing the arena`);
    yield* chat("arena kicked you (Closing the arena). You are back in the lobby.");
    yield* arrived("lobby", 5);

    const clientText = yield* read(clientLog);
    const connects = Array.filter(String.split(clientText, "\n"), String.includes(`Connecting to localhost, ${network.proxy.port}`)).length;
    const lines = yield* proxyLines;
    const leaves = Array.filter(lines, left).length;
    yield* Console.log(`client ${version}: protocol ${protocol}, in the lobby ${(joined / 1000).toFixed(0)} s after start, ${connects} connection, ${leaves} disconnects`);
    yield* Effect.sync(() => {
      // The client's own handshake, as Velocity read it: a vanilla client does not log its version.
      expect(supported).toContain(version);
      expect(connects).toBe(1);
      expect(leaves).toBe(0);
      expect(clientText).not.toContain("[CHAT] You were kicked from arena");
    });
  }).pipe(Effect.scoped);

// The driver would type for every later player too: it leaves with the test.
afterAll(() =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(`${yield* setup}/plugins/minekube/bundles/matrix-driver.js`, { force: true });
  }).pipe(Effect.provide(BunServices.layer))));

for (const version of versions) {
  const known = broken[version];
  (known === undefined ? test : test.failing)(`a ${version} client lands in the lobby, gets /lobby's answer and survives a kick${known === undefined ? "" : ` (known broken: ${known})`}`, () =>
    Effect.runPromise(plays(version).pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
}
