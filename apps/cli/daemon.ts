import { localUrl } from "./addresses.ts";
import { BunHttpServer } from "@effect/platform-bun";
import { defaults } from "@minekube/alchemy/DevSlot";
import { Array, Cause, Clock, Console, Context, Effect, FiberMap, FileSystem, Layer, Option, Path, PlatformError, Order, Redacted, Schema, Scope, Semaphore, Stream, String, SubscriptionRef } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiScalar } from "effect/http-api";
import { SecureRandom } from "effect/crypto";
import { MessageLog } from "effect/ui";
import { AccountNeedsSecret, Api, ProfileNeedsSecret, type Client, ClientEvent, ClientExists, ClientNotFound, type CreateClient, RunsNoBundles, secretHeader } from "./api.ts";
import { isSecret, ownSecret, secretFile } from "./daemon-secret.ts";
import { clientDirectory, launchClient, type LaunchOptions } from "./client.ts";
import * as Host from "./host.ts";
import * as Profiles from "./profiles.ts";
import { slotDefault } from "./installation.ts";
import { localApiFlag } from "./apis.ts";
import { lines, recordings } from "./tail.ts";
import { shownDefault } from "./help.ts";

/** None of a flag one may repeat: one given no times is no required flag. */
const noValues: ReadonlyArray<string> = [];

type State = Pick<Client, "state" | "exitCode" | "message">;

interface Running {
  readonly name: string;
  readonly server: string;
  readonly directory: string;
  /** Whether it plays as a Prism Launcher account, and so runs no bundles. */
  readonly account: boolean;
  /** When it was created: recordings older than this belong to an earlier run. */
  readonly since: number;
  readonly state: SubscriptionRef.SubscriptionRef<State>;
}

const ended = (state: State) => state.state === "exited" || state.state === "failed";
const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(MessageLog.Wire));

/** The clients the daemon runs, each in its own fiber: interrupting it stops the client's process. */
export class Clients extends Context.Service<Clients, {
  readonly list: Effect.Effect<ReadonlyArray<Client>>;
  readonly create: (options: CreateClient) => Effect.Effect<Client, ClientExists | RunsNoBundles>;
  readonly get: (name: string) => Effect.Effect<Running, ClientNotFound>;
  readonly remove: (name: string) => Effect.Effect<void, ClientNotFound>;
  readonly describe: (running: Running) => Effect.Effect<Client>;
  readonly events: (running: Running) => Stream.Stream<ClientEvent>;
  readonly world: (running: Running) => Stream.Stream<Uint8Array>;
}>()("@minekube/cli/daemon/Clients") {}

/** How the daemon starts a client: a process that runs until the Scope closes. */
export class Launcher extends Context.Service<Launcher, {
  /** The client's game directory, with its logs, recordings and bundles. */
  readonly directory: (name: string) => Effect.Effect<string>;
  readonly launch: (
    options: LaunchOptions,
  ) => Effect.Effect<{ readonly exitCode: Effect.Effect<number, PlatformError.PlatformError> }, Effect.Error<ReturnType<typeof launchClient>>, Scope.Scope>;
}>()("@minekube/cli/daemon/Launcher") {}

/** The daemon's secret (`daemon-secret.ts`), which a request needs to start a client as an account, and its file. */
export class DaemonSecret extends Context.Service<DaemonSecret, {
  readonly secret: Redacted.Redacted<string>;
  readonly file: string;
}>()("@minekube/cli/daemon/DaemonSecret") {}

export interface DaemonOptions {
  /** Java executable for the clients (Java 25 for Minecraft 26). */
  readonly java?: string;
}

/** Minecraft with Fabric and the Minekube client runtime, provisioned in the Minekube home (`launchClient`). */
export const minecraft = (options: DaemonOptions = {}) =>
  Layer.effect(Launcher, Effect.gen(function* () {
    const context = yield* Effect.context<Exclude<Effect.Services<ReturnType<typeof launchClient>>, Scope.Scope>>();
    return Launcher.of({
      directory: (name) => clientDirectory(name).pipe(Effect.provide(context)),
      launch: (launch) =>
        Effect.flatMap(Effect.scope, (scope) =>
          launchClient({ ...launch, ...(options.java === undefined ? {} : { java: options.java }) }).pipe(
            Effect.map(({ handle }) => ({ exitCode: handle.exitCode })),
            // The caller's Scope owns the process, whatever Scope the layer was built in.
            Effect.provideService(Scope.Scope, scope),
            Effect.provide(context),
          )),
    });
  }));

const clientsLayer = Layer.effect(Clients, Effect.gen(function* () {
  const launcher = yield* Launcher;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const path = yield* Path.Path;
  const running = new Map<string, Running>();
  const fibers = yield* FiberMap.make<string>();
  // One client is prepared at a time: they share the runtime build and the download cache.
  const preparing = yield* Semaphore.make(1);

  const describe = (client: Running) =>
    Effect.map(SubscriptionRef.get(client.state), (state): Client => ({ name: client.name, server: client.server, directory: client.directory, ...state }));
  const get = (name: string) => Effect.fromNullishOr(running.get(name)).pipe(Effect.mapError(() => ClientNotFound.make({ name })));

  const create = Effect.fn("Clients.create")(function* (request: CreateClient) {
    if (request.account !== undefined && request.bundles !== undefined) return yield* RunsNoBundles.make({ name: request.name });
    const previous = running.get(request.name);
    if (previous !== undefined) {
      const current = yield* SubscriptionRef.get(previous.state);
      if (!ended(current)) return yield* ClientExists.make({ name: request.name });
    }
    const state = yield* SubscriptionRef.make<State>({ state: "starting", exitCode: null, message: null });
    const client: Running = {
      name: request.name,
      server: request.server,
      directory: yield* launcher.directory(request.name),
      account: request.account !== undefined,
      since: yield* Clock.currentTimeMillis,
      state,
    };
    running.set(client.name, client);
    const run = preparing.withPermits(1)(launcher.launch({
      name: request.name,
      server: request.server,
      showWindow: request.showWindow ?? false,
      ...(request.minecraft === undefined ? {} : { minecraft: request.minecraft }),
      ...(request.bundles === undefined ? {} : { bundles: request.bundles }),
      ...(request.account === undefined ? {} : { account: request.account }),
    })).pipe(
      Effect.tap(() => SubscriptionRef.set(state, { state: "running", exitCode: null, message: null })),
      Effect.flatMap((process) => process.exitCode),
      Effect.flatMap((exitCode) => SubscriptionRef.set(state, { state: "exited", exitCode, message: null })),
      // A failure says what failed, as its message; only a defect, unexpected, with its trace.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : SubscriptionRef.set(state, {
          state: "failed",
          exitCode: null,
          message: Option.match(Cause.findErrorOption(cause), { onNone: () => Cause.pretty(cause), onSome: (error) => error.message }),
        })
      ),
      // Removed, or the daemon stops: it ended, so its events end too.
      Effect.onInterrupt(() => SubscriptionRef.set(state, { state: "exited", exitCode: null, message: "stopped" })),
      Effect.scoped,
    );
    yield* FiberMap.run(fibers, client.name, run);
    return yield* describe(client);
  });

  const remove = Effect.fn("Clients.remove")(function* (name: string) {
    yield* get(name);
    yield* FiberMap.remove(fibers, name);
    running.delete(name);
  });

  /** The client's state, then its log once it runs and its bundles' recordings, until it ends. */
  const events = (client: Running): Stream.Stream<ClientEvent> => {
    const states = SubscriptionRef.changes(client.state).pipe(Stream.map((state): ClientEvent => ({ _tag: "State", ...state })));
    const log = Stream.unwrap(SubscriptionRef.changes(client.state).pipe(
      Stream.filter((state) => state.state !== "starting"),
      Stream.runHead,
      Effect.map((state) =>
        Option.isSome(state) && state.value.state !== "failed"
          ? Stream.map(lines(path.join(client.directory, "logs/latest.log")), (line): ClientEvent => ({ _tag: "Log", line }))
          : Stream.empty
      ),
    ));
    const recorded = recordings(path.join(client.directory, "minekube/recordings"), client.since).pipe(
      Stream.flatMap(({ bundle, line }) =>
        Stream.fromIterable(Option.toArray(Option.map(decodeFrame(line), (frame): ClientEvent => ({ _tag: "Recorded", bundle, frame }))))
      ),
    );
    return Stream.mergeAll([states, log, recorded], { concurrency: "unbounded" }).pipe(
      Stream.takeUntil((event) => event._tag === "State" && ended(event)),
      Stream.provideContext(context),
    );
  };

  const encoder = new TextEncoder();
  /** The lines of the client's world stream since it started, as bytes; read every tick, since views move with it. */
  const world = (client: Running): Stream.Stream<Uint8Array> =>
    lines(path.join(client.directory, "minekube/world/stream.ndjson"), client.since, "50 millis").pipe(
      Stream.map((line) => encoder.encode(`${line}\n`)),
      Stream.provideContext(context),
    );

  return Clients.of({
    list: Effect.suspend(() => Effect.forEach([...running.values()], describe, { concurrency: 1 })),
    create,
    get,
    remove,
    describe,
    events,
    world,
  });
}));

const bundleFile = (client: { readonly directory: string }, bundle: string) => `${client.directory}/minekube/bundles/${bundle}.js`;

const clientsGroup = HttpApiBuilder.group(Api, "clients", (handlers) =>
  Effect.gen(function* () {
    const clients = yield* Clients;
    const { secret, file } = yield* DaemonSecret;
    return handlers
      .handle("list", () => clients.list)
      .handle("create", ({ payload, request }) =>
        payload.account === undefined || isSecret({ given: request.headers[secretHeader], secret })
          ? clients.create(payload)
          : Effect.fail(AccountNeedsSecret.make({ file })))
      .handle("get", ({ params }) => Effect.flatMap(clients.get(params.name), clients.describe))
      .handle("remove", ({ params }) => clients.remove(params.name))
      .handle("events", ({ params }) => Effect.map(clients.get(params.name), clients.events))
      .handle("world", ({ params }) => Effect.map(clients.get(params.name), clients.world));
  }));

const bundlesGroup = HttpApiBuilder.group(Api, "bundles", (handlers) =>
  Effect.gen(function* () {
    const clients = yield* Clients;
    const fs = yield* FileSystem.FileSystem;
    return handlers
      .handle("list", ({ params }) =>
        Effect.gen(function* () {
          const client = yield* clients.get(params.name);
          const names = yield* fs.readDirectory(`${client.directory}/minekube/bundles`).pipe(Effect.orElseSucceed(() => []));
          const bundles = Array.map(Array.filter(names, String.endsWith(".js")), (name) => String.slice(name, 0, -3));
          return Array.sort(bundles, Order.String);
        }))
      .handle("install", ({ params, payload }) =>
        Effect.gen(function* () {
          const client = yield* clients.get(params.name);
          if (client.account) return yield* RunsNoBundles.make({ name: client.name });
          yield* fs.makeDirectory(`${client.directory}/minekube/bundles`, { recursive: true }).pipe(Effect.orDie);
          yield* fs.writeFileString(bundleFile(client, params.bundle), payload).pipe(Effect.orDie);
        }))
      .handle("uninstall", ({ params }) =>
        Effect.gen(function* () {
          const client = yield* clients.get(params.name);
          yield* fs.remove(bundleFile(client, params.bundle), { force: true }).pipe(Effect.orDie);
        }));
  }));

/** The profiler of the slot's dev server: every request needs the daemon's secret, since the daemon holds the token of the server's endpoint. */
const profilesGroup = HttpApiBuilder.group(Api, "profiles", (handlers) =>
  Effect.gen(function* () {
    const { secret, file } = yield* DaemonSecret;
    const context = yield* Effect.context<Profiles.DevServer | HttpClient.HttpClient | FileSystem.FileSystem | Path.Path>();
    const allowed = <A, E>(
      request: HttpServerRequest.HttpServerRequest,
      effect: Effect.Effect<A, E, Profiles.DevServer | HttpClient.HttpClient | FileSystem.FileSystem | Path.Path>,
    ) => isSecret({ given: request.headers[secretHeader], secret }) ? Effect.provide(effect, context) : Effect.fail(ProfileNeedsSecret.make({ file }));
    return handlers
      .handle("status", ({ request }) => allowed(request, Profiles.status))
      .handle("start", ({ payload, request }) => allowed(request, Profiles.start(payload)))
      .handle("stop", ({ request }) => allowed(request, Profiles.stop()))
      .handle("snapshot", ({ request }) => allowed(request, Profiles.snapshot()))
      .handle("list", ({ request }) => allowed(request, Profiles.list()))
      .handle("get", ({ params, request }) => allowed(request, Profiles.describe(params.id)))
      .handle("file", ({ params, request }) => allowed(request, Profiles.file(params.id, params.file)));
  }));

const loopbackNames = ["127.0.0.1", "localhost", "[::1]"];

/**
 * Answers only requests addressed to this machine by name, as `mk client` and the Vite plugin address it: a web page
 * whose own name resolves to 127.0.0.1 (DNS rebinding) sends its name instead, and gets nothing.
 */
const loopbackOnly = HttpRouter.middleware((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const name = String.replace(/:\d+$/, "")(request.headers.host ?? "");
    if (!Array.contains(loopbackNames, name)) return HttpServerResponse.text("The Minekube daemon answers requests to 127.0.0.1 or localhost only.", { status: 421 });
    return yield* app;
  }), { global: true });

/** The daemon's routes for any `Launcher`: the API, its OpenAPI document at `/openapi.json`, and a reference page at `/docs`. */
export const routes = Layer.mergeAll(HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }), HttpApiScalar.layer(Api, { path: "/docs" }), loopbackOnly).pipe(
  Layer.provide([clientsGroup, bundlesGroup, profilesGroup]),
  Layer.provide(clientsLayer),
);

/** The daemon's secret, made in the Minekube home on its first start. */
export const secretLayer = Layer.effect(DaemonSecret, Effect.gen(function* () {
  const secret = yield* ownSecret;
  return DaemonSecret.of({ secret, file: yield* secretFile });
})).pipe(Layer.provide(SecureRandom.layerWebCrypto));

/** The daemon's routes, starting Minecraft clients. */
export const layer = (options: DaemonOptions = {}) =>
  routes.pipe(Layer.provide(minecraft(options)), Layer.provide(secretLayer), Layer.provide(Profiles.devServer), Layer.provide(FetchHttpClient.layer));

export const daemonCommand = Command.make("daemon", {
  port: Flag.Int("port").pipe(
    Flag.withDefault(slotDefault(({ daemon }) => daemon)),
    shownDefault(`${defaults.daemon}, moved by MINEKUBE_DEV_SLOT`),
    Flag.withDescription("The port on 127.0.0.1."),
  ),
  java: Flag.String("java").pipe(Flag.optional, Flag.withDescription(
    "Java executable for the clients (Java 25 for Minecraft 26) and the instances. Defaults to the pinned GraalVM, as for `mk server`.",
  )),
  host: Flag.Boolean("host").pipe(Flag.withDefault(false), Flag.withDescription(
    "Also run managed instances as processes on this machine (the process host), for the networks that grant the host (mk hosts grant), as the API says them live, or only those --network names: " +
      "each in instances/<network>/<name> of the Minekube home, its volumes as directories in volumes/<network>/<volume>.",
  )),
  network: Flag.String("network").pipe(Flag.atLeast(0), Flag.withDefault(noValues), Flag.withDescription("With --host: a network whose managed instances it runs. Without it, every network that grants the host.")),
  api: localApiFlag("With --host: the Minekube API whose networks it runs: local, a name this build knows, or a URL. Defaults to the local one (mk api)."),
  hostId: Flag.String("host-id").pipe(Flag.optional, Flag.withMetavar("id"), Flag.withDescription(
    "With --host: the host's id at the API (mk hosts create). Defaults to the local API's own host, `host`.",
  )),
  enrollFile: Flag.String("enroll-file").pipe(Flag.optional, Flag.withMetavar("file"), Flag.withDescription(
    "With --host: a file with an enrollment code (mk hosts enroll <host>, good once for 15 minutes): the host makes a key of its own, shows the code with its public half and keeps the key in --host-key-file. " +
      "Removed once used. Not needed for an API on this machine, whose host mk enrolls itself.",
  )),
  hostKeyFile: Flag.String("host-key-file").pipe(Flag.optional, Flag.withMetavar("file"), Flag.withDescription(
    "With --host: where the host keeps its key (mode 600). Defaults to a file in the slot's instances directory.",
  )),
  relay: Flag.String("relay").pipe(Flag.atLeast(0), Flag.withDefault(noValues), Flag.withDescription("With --host: an iroh relay the instances' connectors pick their home relay from. Defaults to the local relay's (mk relay) for an API on this machine; required for any other.")),
  offlineMode: Flag.Boolean("offline-mode").pipe(Flag.withDefault(false), Flag.withDescription(
    "With --host: players join the instances without a Minecraft account, as the clients of mk client do. Only for a relay nobody else reaches.",
  )),
  eula: Flag.Boolean("accept-eula").pipe(Flag.withDefault(false), Flag.withDescription("With --host: accept the Minecraft EULA (https://aka.ms/MinecraftEULA) for the instances' Paper servers.")),
}, ({ port, java, host, network, api, hostId, enrollFile, hostKeyFile, relay, offlineMode, eula }) =>
  Effect.gen(function* () {
    if (host) {
      // What it needs missing fails the command; a host that stops later says why.
      // No dev host: servers as production runs them, whatever their spec or mk's own environment says, as a host may run anyone's.
      const processHost = yield* Host.serve({ api, ...(network.length === 0 ? {} : { networks: network }), ...(Option.isSome(hostId) ? { host: hostId.value } : {}), enrollmentFile: enrollFile, keyFile: hostKeyFile, relays: relay, offlineMode, eula, java });
      yield* Effect.forkScoped(processHost.run.pipe(Effect.catch((error) => Console.error(`The process host stopped: ${error.message}`))));
    }
    yield* Console.log(`Minekube daemon on ${localUrl(port)}: API reference at /docs, OpenAPI at /openapi.json`);
    return yield* Layer.launch(HttpRouter.serve(layer(Option.isSome(java) ? { java: java.value } : {}), { disableListenLog: true }).pipe(
      Layer.provide(BunHttpServer.layer({ port, hostname: "127.0.0.1" })),
    ));
  }).pipe(Effect.scoped)).pipe(
    Command.withShortDescription("Run the daemon that runs Minecraft clients"),
    Command.withDescription(
      "Run the Minekube daemon: an HTTP API on 127.0.0.1 that starts Minecraft clients, installs their bundles and streams what happens in them. " +
        "Its API reference is at /docs, its OpenAPI at /openapi.json.\n\n" +
        "With --host it is also the process host, which runs a network's managed instances as processes on this machine.",
    ),
  );
