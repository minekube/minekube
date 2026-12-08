// The hub's view from a player's side: a real Minecraft client joins the hub on the Minestom dev server, sees the
// key the view floats ahead of the arrival, and clicks it. The click must reach the view as LoginRequested, the hub
// must get a code from the Minekube API (LoginIssued), and the client must open the dialog that shows it. Then the
// bot presses "New code": the hub asks again, and the client must show the dialog anew, while the code comes and
// with it, without dropping its connection.
//
// Then where a player plays: a bot gets a code with /login, the test logs in to mk with it at the local API, as
// `mk login --code` does, and the hub must show the bot its networks on its own: none yet, then one with nothing
// deployed once the test made one, then one to join once the test deployed to it. The bot presses "Join", and
// Minecraft's transfer must take it to `<network>.localhost` on the port it reached the hub by, as the relay is
// reached: the test stands in for the relay there, reads the handshake and passes the player on, as the relay does,
// with the handshake as the client sent it. The first transfer goes to a Minestom server (the hub's own), the second
// to a Paper server: each must take the transferred player in, and the bot says whose world it landed in. Then it
// joins the hub again, and the hub greets it with its networks in the chat. The bot's pictures of each go to
// `.dev/hub/`.
//
// It needs the Minestom dev server as a server of the network `play`, which is the local API's login server, and
// offline at the local API so a bot may join: `mk server --platform minestom --login-server --join play`, and the Paper dev server of the next dev slot, which takes the
// second transfer: `MINEKUBE_DEV_SLOT=<slot + 1> mk server --platform paper`. Then `bun run test:e2e:minestom` from
// the repo root. The client runs in a Minekube daemon started for the test, used through its API like `mk client`
// does; the first run downloads it.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultMinestom, installMinestomBundle } from "@minekube/cli/dev";
import { loginKeys } from "@minekube/alchemy";
import * as Build from "@minekube/alchemy/Build";
import * as Vite from "@minekube/alchemy/Vite";
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { addressesOf, devAddresses, localApi } from "@minekube/alchemy/DevSlot";
import { expect, test } from "bun:test";
import * as net from "node:net";
import { Array, Clock, Console, Effect, FileSystem, Layer, Option, Path, Random, Schedule, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

class NotYet extends Schema.TaggedError<NotYet, { readonly brand: unique symbol }>()("NotYet", { waitingFor: Schema.String }) {}

/** A line of the hub's recording, as far as this test reads it. */
const Entry = Schema.Struct({ message: Schema.optional(Schema.Struct({ _tag: Schema.String, code: Schema.optional(Schema.String) })) });
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

const id = "hub";
const player = "HubBot";

const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

/** Retries `check` every 250 ms until it holds, for up to `seconds`. */
const until = <A, E, R>(waitingFor: string, check: Effect.Effect<A | undefined, E, R>, seconds: number) =>
  check.pipe(
    Effect.filterOrFail((value): value is A => value !== undefined, () => NotYet.make({ waitingFor })),
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: seconds * 4, while: Schema.is(NotYet) }),
  );

const revision = (bundle: string) => String.slice(new Bun.CryptoHasher("sha256").update(bundle).digest("hex"), 0, 8);

/**
 * The hub's bundle, marked with when it was built: a revision of its own each time. The tests install it under the
 * same name one after the other, and the runtime starts nothing new for the same bytes put back before it saw them
 * go, as a run that was stopped leaves them too.
 */
const hubBundle = Effect.fn("hubBundle")(function* (project: string) {
  // What `Minekube.LoginServerToken` records when a stack plans: the API the hub asks, and how a player logs in there.
  const api = yield* localApi;
  const built = yield* Build.bundleOfClass({
    main: `${project}/src/game.ts`,
    name: "hub",
    platform: "minestom",
    env: { [loginKeys.api]: api, [loginKeys.command]: `mk login --api ${api} --code` },
  });
  return `${built}\n// built at ${yield* Clock.currentTimeMillis}\n`;
});

/** What a client said it came for, in the handshake it opened a connection with. */
interface Handshake {
  readonly host: string;
  readonly port: number;
  /** 2 for a login, 3 for a login after a transfer. */
  readonly intent: number;
}

/** A VarInt at `at` of `bytes`, and where the next value starts; none where `bytes` ends first. */
const varInt = (bytes: Uint8Array, at: number): Option.Option<readonly [number, number]> => {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    const byte = bytes[at + index];
    if (byte === undefined) return Option.none();
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) return Option.some([value, at + index + 1]);
  }
  return Option.none();
};

/** The handshake at the start of `bytes`, once all of it came. */
const handshakeOf = (bytes: Uint8Array): Option.Option<Handshake> =>
  Option.gen(function* () {
    const [length, body] = yield* varInt(bytes, 0);
    if (bytes.length < body + length) return yield* Option.none();
    const [, protocol] = yield* varInt(bytes, body);
    const [, hostLength] = yield* varInt(bytes, protocol);
    const [size, host] = yield* varInt(bytes, hostLength);
    const portAt = host + size;
    const [intent] = yield* varInt(bytes, portAt + 2);
    return { host: new TextDecoder().decode(bytes.slice(host, portAt)), port: ((bytes[portAt] ?? 0) << 8) | (bytes[portAt + 1] ?? 0), intent };
  });

/**
 * Where a relay would stand: a port on this machine that passes each connection on, its handshake as the client sent
 * it, to the port `route` picks by the handshake and the handshakes before it; and the handshakes, in order.
 */
const relayTo = (route: (handshake: Handshake, before: ReadonlyArray<Handshake>) => number) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: net.Server; readonly port: number; readonly seen: Array<Handshake> }>((resume) => {
      const seen: Array<Handshake> = [];
      const server = net.createServer((client) => {
        let first = new Uint8Array(0);
        const listen = (chunk: Uint8Array) => {
          const joined = new Uint8Array(first.length + chunk.length);
          joined.set(first);
          joined.set(chunk, first.length);
          first = joined;
          const handshake = handshakeOf(first);
          if (Option.isNone(handshake)) return;
          client.off("data", listen);
          client.pause();
          const upstream = net.connect(route(handshake.value, [...seen]), "127.0.0.1", () => {
            upstream.write(first);
            client.pipe(upstream);
            upstream.pipe(client);
            client.resume();
          });
          seen.push(handshake.value);
          client.on("error", () => upstream.destroy());
          client.on("close", () => upstream.destroy());
          upstream.on("error", () => client.destroy());
          upstream.on("close", () => client.destroy());
        };
        client.on("data", listen);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(Effect.succeed({ server, port: address !== null && typeof address === "object" ? address.port : 0, seen }));
      });
    }),
    ({ server }) => Effect.sync(() => server.close()),
  );

test("a player clicks the key the hub's view floats, gets the login dialog, and a new code in it", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const project = path.join(import.meta.dir, "..");
    const hub = yield* hubBundle(project);
    // Each start of a revision records its messages in a file of its own, named by the revision: the one that is new.
    const recordings = path.join(server, "minekube/recordings", id);
    const listed = fs.readDirectory(recordings).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const before = yield* listed;
    yield* installMinestomBundle(server, id, hub);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    const recording = yield* until(
      "the hub's revision",
      Effect.map(listed, (files) =>
        Option.getOrUndefined(Array.findFirst(files, (file) => String.endsWith(file, `-${revision(hub)}.ndjson`) && !Array.contains(before, file)))),
      60,
    );

    const api = yield* HttpApiClient.make(Api);
    yield* api.clients.remove({ params: { name: player } }).pipe(Effect.ignore);
    const bot = yield* Vite.bundle({ root: import.meta.dir, entry: "bot/client/click.ts", prelude: Vite.preludes.client });
    const started = yield* Clock.currentTimeMillis;
    const client = yield* api.clients.create({ payload: { name: player, server: `localhost:${port}`, bundles: { click: bot } } });
    yield* Effect.addFinalizer(() => api.clients.remove({ params: { name: player } }).pipe(Effect.ignore));
    const log = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));

    // The first run downloads the client; booting takes the better part of a minute.
    // The bot says when it looked, so a log an earlier run left does not count.
    const screen = yield* until(
      "the bot's click",
      Effect.map(log, (text) =>
        Option.getOrUndefined(Option.flatMap(String.match(text, /hub-e2e at (\d+) screen (.+) new code (.+)/), (match) => (Number(match[1]) >= started ? Option.fromUndefinedOr(`${match[2]} | ${match[3]}`) : Option.none())))),
      600,
    );
    // The recording is written behind the game: read it until the code is in it, or for 15 s.
    const read = Effect.map(
      fs.readFileString(path.join(recordings, recording)),
      (text) =>
        Array.filter(
          Array.flatMap(String.split(text, "\n"), (line) => Option.toArray(Option.flatMap(decodeEntry(line), (entry) => Option.fromUndefinedOr(entry.message?._tag)))),
          (tag) => tag === "Joined" || tag === "LoginRequested" || tag === "NewCodeRequested" || tag === "LoginIssued",
        ),
    );
    const flow = yield* until("the new code in the recording", Effect.map(read, (tags) => (Array.filter(tags, (tag) => tag === "LoginIssued").length >= 2 ? tags : undefined)), 15).pipe(
      Effect.catchTag("NotYet", () => read),
    );
    expect(flow).toEqual(["Joined", "LoginRequested", "LoginIssued", "NewCodeRequested", "LoginIssued"]);
    expect(screen).toBe("dialog: Log in to mk | dialog: Log in to mk");
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);

test("a player who logs in to mk with the hub's code sees their networks there, and joins one", () =>
  Effect.runPromise(Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* defaultMinestom;
    const { port } = (yield* devAddresses).server;
    const project = path.join(import.meta.dir, "..");
    const hub = yield* hubBundle(project);
    const recordings = path.join(server, "minekube/recordings", id);
    const listed = fs.readDirectory(recordings).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const before = yield* listed;
    yield* installMinestomBundle(server, id, hub);
    yield* Effect.addFinalizer(() => fs.remove(path.join(server, "minekube/bundles", `${id}.js`), { force: true }).pipe(Effect.ignore));
    const recording = yield* until(
      "the hub's revision",
      Effect.map(listed, (files) =>
        Option.getOrUndefined(Array.findFirst(files, (file) => String.endsWith(file, `-${revision(hub)}.ndjson`) && !Array.contains(before, file)))),
      60,
    );
    const messages = Effect.map(
      fs.readFileString(path.join(recordings, recording)),
      (text) => Array.flatMap(String.split(text, "\n"), (line) => Option.toArray(Option.flatMap(decodeEntry(line), (entry) => Option.fromUndefinedOr(entry.message)))),
    );

    // A player the API has never seen, so the hub has not greeted them before, and a network of their own.
    const run = (yield* Random.nextIntBetween(0, 36 ** 5)).toString(36);
    const name = `Net${run}`;
    const network = `e2e-${run}`;
    // Joins go to the hub; the first transfer to a Minestom server (the hub's own), the second to the Paper server.
    const paper = addressesOf((yield* devAddresses).slot + 1).server.port;
    const relay = yield* relayTo((handshake, before) =>
      handshake.intent === 3 && Array.some(before, (earlier) => earlier.intent === 3) ? paper : port
    );
    const daemonApi = yield* HttpApiClient.make(Api);
    const bot = yield* Vite.bundle({ root: import.meta.dir, entry: "bot/client/networks.ts", prelude: Vite.preludes.client });
    const started = yield* Clock.currentTimeMillis;
    const client = yield* daemonApi.clients.create({ payload: { name, server: `localhost:${relay.port}`, bundles: { networks: bot } } });
    yield* Effect.addFinalizer(() => daemonApi.clients.remove({ params: { name } }).pipe(Effect.ignore));
    const log = fs.readFileString(path.join(client.directory, "logs/latest.log")).pipe(Effect.orElseSucceed(() => ""));
    /** What the bot said after `step` in this run. */
    const said = (step: string, seconds: number) =>
      until(
        `the bot's ${step}`,
        Effect.map(log, (text) =>
          Option.getOrUndefined(Array.findFirst(String.split(text, "\n"), (line) => {
            const match = String.match(line, new RegExp(`hub-net at (\\d+) ${step}(.*)`));
            return Option.isSome(match) && Number(match.value[1]) >= started ? Option.some(String.trim(match.value[2] ?? "")) : Option.none<string>();
          }))),
        seconds,
      );

    // The first run downloads the client; booting takes the better part of a minute.
    yield* said("coded", 600);
    const code = yield* until(
      "the code in the recording",
      Effect.map(messages, (all) => Option.getOrUndefined(Option.flatMap(Array.findLast(all, (message) => message._tag === "LoginIssued"), (message) => Option.fromUndefinedOr(message.code)))),
      15,
    );
    // mk login --code: the code becomes a session of the bot's account.
    // The local API over the network, not the daemon's test client.
    const minekube = yield* localApi;
    const anyone = yield* HttpApiClient.make(MinekubeApi, { baseUrl: minekube }).pipe(Effect.provide(FetchHttpClient.layer));
    const session = yield* anyone.session.start({ payload: { code, device: "hub-e2e" } });
    const account = yield* HttpApiClient.make(MinekubeApi, { baseUrl: minekube, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(session.access)) }).pipe(
      Effect.provide(FetchHttpClient.layer),
    );

    // The client adds a button of its own to a server's dialog, after the dialog's.
    const none = yield* said("none", 60);
    expect(none).toStartWith("Copy command, Get started, Done");
    yield* account.account.create({ payload: { network } });
    const undeployed = yield* said("undeployed", 90);
    expect(undeployed).toStartWith(`${network}: deploy first, Done`);
    yield* account.admin.publish({ payload: { network, selector: "", bundles: [{ name: "game", platform: "paper", source: "export default 1;" }] } });
    const deployed = yield* said("deployed", 90);
    expect(deployed).toStartWith(`Join ${network}, Done`);
    const pressed = yield* said("pressed", 30);
    expect(pressed).toBe(`Join ${network}`);

    // The transfer: a new connection to the network's address, on the port the bot reached the hub by, which the
    // Minestom server takes, then, the second time, the Paper server.
    const landed = yield* said("landed 1", 60);
    expect(landed).toBe("Minestom");
    const again = yield* said("landed 2", 120);
    expect(again).toBe("Paper");
    const transfers = Array.filter(relay.seen, (handshake) => handshake.intent === 3);
    expect(transfers).toEqual([
      { host: `${network}.localhost`, port: relay.port, intent: 3 },
      { host: `${network}.localhost`, port: relay.port, intent: 3 },
    ]);
    const recorded = yield* messages;
    const tags = Array.map(recorded, (message) => message._tag);
    // The code, then the networks the hub learned of on its own, then the join.
    const [issued, found, joined] = [tags.indexOf("LoginIssued"), tags.indexOf("NetworksFound", tags.indexOf("LoginIssued")), tags.indexOf("JoinRequested")];
    expect([issued >= 0, found > issued, joined > found]).toEqual([true, true, true]);

    const out = path.join(import.meta.dir, "../../../../.dev/hub");
    yield* fs.makeDirectory(out, { recursive: true });
    const keep = Effect.fn(function* (shots: ReadonlyArray<string>) {
      for (const shot of shots) {
        const target = path.join(out, `hub-${shot}.png`);
        yield* fs.copyFile(path.join(client.directory, "screenshots", `hub-${shot}.png`), target);
        yield* Console.log(target);
      }
    });
    yield* keep(["networks-none", "networks-chat", "networks-undeployed", "networks-deployed"]);

    // Back in the hub, logged in to mk before: greeted with the network, a click away.
    yield* daemonApi.clients.remove({ params: { name } });
    const greeted = yield* Vite.bundle({ root: import.meta.dir, entry: "bot/client/greeted.ts", prelude: Vite.preludes.client });
    yield* daemonApi.clients.create({ payload: { name, server: `localhost:${relay.port}`, bundles: { greeted } } });
    yield* said("greeted", 300);
    yield* keep(["networks-greeting"]);
  }).pipe(Effect.scoped, Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 900_000);
