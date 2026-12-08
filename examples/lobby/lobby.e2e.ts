// The lobby from a player's view: a real Minecraft client joins the dev network
// (`mk server --network`: Velocity in front of `lobby` and `arena`) and plays it the way a player
// would, by typing commands. Halfway, the proxy bundle is swapped for a new revision while the client
// stays connected, and a backend kicks the player. The client runs in a Minekube daemon started for the
// test, used through its API like `mk client` does. Run with `bun run test:e2e` from the repo root.
// Local only: it needs the dev network and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultNetwork, installProxyBundle } from "@minekube/cli/dev";
import * as Vite from "@minekube/alchemy/Vite";
import { gradleProperties } from "@minekube/cli/properties";
import { rcon } from "@minekube/cli/rcon";
import { devNetwork, readProperties } from "@minekube/cli/server";
import { describe, expect, test } from "bun:test";
import { lobbyBundle } from "./test/bundle.ts";
import { Array, Clock, Console, Effect, FileSystem, Layer, Option, Order, Path, Record, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** A line of the lobby bundle's recording, as far as this test reads it. */
const Entry = Schema.Struct({
  _tag: Schema.String,
  at: Schema.optional(Schema.Finite),
  message: Schema.optional(Schema.Struct({ _tag: Schema.String })),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));
/** A string as a JavaScript string literal. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

const id = "lobby";
const player = "NetBot";

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds = 30) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => NotYet.make({ waitingFor })),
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
    const started = yield* Clock.currentTimeMillis;
    const root = yield* defaultNetwork;
    const network = yield* devNetwork;
    const proxy = path.join(root, network.proxy.name);
    const proxyLog = path.join(proxy, "logs/latest.log");
    const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    const targets = yield* Effect.forEach(network.servers, (server) =>
      Effect.map(readProperties(path.join(root, server.name)), (properties) =>
        [server.name, { host: "127.0.0.1", port: server.rconPort, password: properties.get("rcon.password") ?? "" }] as const), { concurrency: 1 });
    const servers = Record.fromEntries(targets);
    /** The backend the player is on, by asking each over RCON whom it has. */
    const playingOn = Effect.map(
      Effect.forEach(Record.toEntries(servers), ([name, target]) =>
        Effect.map(rcon(target, "list"), (reply) => String.includes(reply, player) ? name : undefined), { concurrency: 1 }),
      (names) => Array.findFirst(names, (name) => name !== undefined),
    );
    const on = (server: string) =>
      until(`${player} on ${server}`, Effect.map(playingOn, (name) => Option.contains(name, server) ? server : undefined));

    // Revision one, installed as `mk dev` does.
    const project = import.meta.dir;
    const first = yield* lobbyBundle(project);
    const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);
    const proxyLogStart = yield* Effect.map(read(proxyLog), String.length);
    yield* installProxyBundle(proxy, id, first);
    yield* until("revision one", Effect.map(read(proxyLog), (log) => String.includes(log, `${id} (${revision(first)})`) || undefined));

    // A real client joins through Velocity and lands in the lobby.
    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${network.proxy.port}`, bundles: {} } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const clientLog = path.join(client.directory, "logs/latest.log");
    yield* on("lobby").pipe(Effect.timeout("3 minutes"));
    const clientVersion = yield* Effect.map(read(clientLog), (log) =>
      Option.getOrUndefined(Option.flatMap(String.match(log, /Minecraft (\d[\w.-]*)/), (match) => Option.fromUndefinedOr(match[1]))));

    // Each step is a client bundle that types one command, as the player would.
    let steps = 0;
    const type = Effect.fn("type")(function* (command: string) {
      const entry = path.join(project, ".minekube", "command.ts");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      const literal = yield* stringLiteral(command);
      yield* fs.writeFileString(entry, `import { run } from "../client/command.ts";\nexport default run(${literal});\n`);
      const bundle = yield* Vite.bundle({ root: project, entry, prelude: "@minekube/client/prelude" });
      yield* api.bundles.install({ params: { name: player, bundle: "command" }, payload: `${bundle}\n// step ${++steps}\n` });
    });
    const chat = (text: string) => until(`chat: ${text}`, Effect.map(read(clientLog), (log) => String.includes(log, `[CHAT] ${text}`) || undefined));
    const actionBar = (text: string) => until(`action bar: ${text}`, Effect.map(read(clientLog), (log) => String.includes(log, `[ACTION BAR] ${text}`) || undefined));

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
    // Only the bundle's own word on it: Velocity adds none of its own.
    const velocitySaid = yield* Effect.map(read(clientLog), String.includes("[CHAT] You were kicked from arena"));

    // Revision two changes what `/lobby` says. It is swapped in while the player stays connected.
    const second = String.replace(first, "Sending you to the lobby.", "Back to the lobby you go.");
    expect(second).not.toBe(first);
    const beforeSwap = yield* Effect.map(read(proxyLog), String.length);
    const swapStarted = yield* Clock.currentTimeMillis;
    yield* installProxyBundle(proxy, id, second);
    yield* until("revision two", Effect.map(read(proxyLog), (log) => String.includes(String.slice(log, beforeSwap), `Reloaded ${id} (${revision(second)})`) || undefined));
    const swapped = (yield* Clock.currentTimeMillis) - swapStarted;
    // The runtime tells every player of a development instance in the action bar, not in chat.
    yield* actionBar(`✔ ${id} reloaded · ${revision(second)}`);

    yield* type("server arena");
    yield* on("arena");
    const asked = yield* Clock.currentTimeMillis;
    yield* type("lobby");
    yield* chat("Back to the lobby you go.");
    const answered = (yield* Clock.currentTimeMillis) - asked;
    yield* on("lobby");

    // One connection the whole time: the client connected once and the proxy never saw it leave.
    const clientLines = yield* Effect.map(read(clientLog), String.split("\n"));
    const proxyLines = yield* Effect.map(read(proxyLog), (log) => String.split(String.slice(log, proxyLogStart), "\n"));
    const connects = Array.filter(clientLines, String.includes(`Connecting to localhost, ${network.proxy.port}`)).length;
    const leaves = Array.filter(proxyLines, (line) => String.includes(line, `[connected player] ${player} `) && String.includes(line, "has disconnected")).length;
    const state = yield* api.clients.get({ params: { name: player } });
    yield* Console.log(`client ${clientVersion}: swap logged ${swapped} ms after install, new /lobby answered in ${answered} ms, ${connects} connection, ${leaves} disconnects, ${steps} commands`);
    yield* Effect.sync(() => {
      expect(clientVersion).toBe(version);
      expect(connects).toBe(1);
      expect(leaves).toBe(0);
      expect(velocitySaid).toBe(false);
      expect(state.state).toBe("running");
    });

    // The bundle's own recording saw both /lobby runs and the kick, across both revisions.
    const recordings = path.join(proxy, "plugins/minekube/recordings", id);
    const updates: string[] = [];
    const files = yield* fs.readDirectory(recordings);
    for (const name of Array.sort(files, Order.String)) {
      const text = yield* fs.readFileString(path.join(recordings, name));
      for (const line of String.split(text, "\n")) {
        const entry = decodeEntry(line);
        if (entry._tag === "Some" && entry.value._tag === "Update" && (entry.value.at ?? 0) >= started && entry.value.message !== undefined) {
          updates.push(entry.value.message._tag);
        }
      }
    }
    yield* Effect.sync(() => {
      expect(updates).toContain("AskedForLobby");
      expect(updates).toContain("Kicked");
    });
  }).pipe(Effect.scoped);

describe("the lobby", () =>
  Effect.runPromise(Effect.gen(function* () {
    const { minecraftVersion: pinned } = yield* gradleProperties("fabric", ["minecraftVersion"]);
    const context = yield* Effect.context<BunServices.BunServices>();
    const run = Effect.runPromiseWith(context);
    for (const version of [pinned]) {
      test(`a ${version} client keeps its connection through /lobby, a hot swap and a kick`, () =>
        run(plays(version).pipe(Effect.provide(daemon))), 600_000);
    }
  }).pipe(Effect.provide(BunServices.layer))));
