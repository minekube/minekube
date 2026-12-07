import { fromJava, Instance, Instances, Jvm, Paper, PaperServer, toJava } from "@minekube/paper";
import { Array, Cause, Effect, Exit, Fiber, Layer, Schedule, Schema, Stream, String } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { CompletableFuture, Thread } from "./jdk.ts";

// A game that reports what the runtime does for it: which revision answers, on which thread (its own
// handlers, and JS functions Paper or a future calls from other threads), whether a JS number reached a
// `float` parameter, how Java exceptions and resources reach Effect, and what the Web globals do.
// Used by runtime.e2e.ts, never by players.
const Bukkit = Java.type("org.bukkit.Bukkit");
const Color = Java.type("org.bukkit.Color");
const Text = Java.type("net.kyori.adventure.text.Component");
const DustOptions = Java.type("org.bukkit.Particle$DustOptions");
const FileAlreadyExistsException = Java.type("java.nio.file.FileAlreadyExistsException");
const Files = Java.type("java.nio.file.Files");
const Paths = Java.type("java.nio.file.Paths");
const Sound = Java.type("org.bukkit.Sound");

const thread = () => Thread.currentThread().getName();

/** The methods a bundle's request to the Minekube API may have. */
const methods = ["GET", "PUT", "PATCH", "DELETE"] as const;

/** A typed API as a game declares one, such as the Minekube API: one POST with a JSON payload. */
const Login = Schema.Struct({ player: Schema.String });
/** A string as a JavaScript string literal. */
const stringLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
class ProbeApi extends HttpApi.make("probe").add(
  HttpApiGroup.make("logins").add(HttpApiEndpoint.post("login", "/v1/logins", { payload: Login, success: Schema.Struct({ code: Schema.String }) })),
) {}

const dust = new DustOptions(Color.RED, 1.4).getSize().toFixed(1);

// A mounted component, to show what a defect in a Command does to a running game, and what a server command of
// its own, `/tell-probe`, hears.
// A countdown, too: a timer Subscription to a Schedule its Model asks for only while it counts down.
const CounterMessage = UiSchema.TaggedEnum({
  Asked: {},
  Crashed: {},
  Told: { by: Schema.String, words: Schema.Array(Schema.String) },
  CountdownStarted: {},
  Ticked: {},
});
class Seen extends Command.Service<Seen>()("probe/Seen", { args: { count: Schema.Int } }) {}
class Counted extends Command.Service<Counted>()("probe/Counted", { args: { ticks: Schema.Int } }) {}
class Heard extends Command.Service<Heard>()("probe/Heard", { args: { by: Schema.String, words: Schema.Array(Schema.String) } }) {}
class Crash extends Command.Service<Crash>()("probe/Crash", {}) {}
const Counter = Component.define({
  name: "ProbeCounter",
  model: Schema.Struct({ count: Schema.Int, remaining: Schema.Int, ticks: Schema.Int }),
  message: CounterMessage,
}).logic({
  init: ($) => $.set({ count: 0, remaining: 0, ticks: 0 }),
  update: {
    Asked: ($) => $.evolve({ count: $.model.count + 1 }).run(Seen.make({ count: $.model.count + 1 })),
    Crashed: ($) => $.run(Crash.make()),
    Told: ($, told) => $.run(Heard.make(told)),
    CountdownStarted: ($) => $.evolve({ remaining: 3 }),
    Ticked: ($) => $.evolve({ remaining: $.model.remaining - 1, ticks: $.model.ticks + 1 }).run(Counted.make({ ticks: $.model.ticks + 1 })),
  },
  subscriptions: ({ model }) => [
    model.remaining > 0 && Subscription.make("countdown", Stream.fromSchedule(Schedule.spaced("100 millis")).pipe(Stream.as(CounterMessage.Ticked()))),
  ],
});
let mounted = 0;
let counted = 0;
let heard = "nothing";
const counterCommands = Layer.mergeAll(
  Heard.toLayer(Effect.succeed(({ by, words }) => Effect.sync(() => {
    heard = `${by}:${Array.join(words, ",")}:${thread()}`;
  }))),
  Seen.toLayer(Effect.succeed(({ count }) => Effect.sync(() => {
    mounted = count;
  }))),
  Counted.toLayer(Effect.succeed(({ ticks }) => Effect.sync(() => {
    counted = ticks;
  }))),
  // A bug in a Command: Java throws an unchecked exception.
  Crash.toLayer(Effect.succeed(() => Effect.sync(() => {
    Paths.get("\u0000");
  }))),
);
const ProbeCounter = Paper.component(Counter).make({
  subscriptions: () => [
    // The RCON listener below cancels every probe-* command first, so this one asks to hear cancelled events too.
    Paper.event("org.bukkit.event.server.RemoteServerCommandEvent", (event) => {
      const command = event.getCommand();
      return command === "probe-ask" ? CounterMessage.Asked()
        : command === "probe-crash" ? CounterMessage.Crashed()
        : command === "probe-countdown" ? CounterMessage.CountdownStarted()
        : undefined;
    }, { ignoreCancelled: false }),
    // Not named probe-*: those the RCON listener below takes before any command runs.
    Paper.command("tell-probe", (sender, words) => CounterMessage.Told({ by: sender.getName(), words }), {
      suggest: (_, words) => [`${words.length}`, "words"],
    }),
    // Only for senders with the permission, which RCON has.
    Paper.command("guarded-probe", (sender, words) => CounterMessage.Told({ by: sender.getName(), words: ["guarded", ...words] }), {
      permission: "minekube.probe.guarded",
    }),
  ],
});

export default Paper.make(Effect.gen(function* () {
  const { host, plugin } = yield* PaperServer;
  const folder = plugin.getDataFolder().toPath();
  const file = folder.resolve("probe.txt");
  yield* Jvm.attempt(Files, (files) => files.writeString(file, "probe"));
  // A declared checked exception is the typed failure, the Java exception itself.
  const checked = yield* Jvm.attempt(Files, (files) => files.createDirectory(folder)).pipe(
    Effect.match({ onFailure: (error) => error instanceof FileAlreadyExistsException ? "FileAlreadyExistsException" : error.toString(), onSuccess: () => "none" }),
  );
  // An unchecked one is a defect.
  const unchecked = yield* Jvm.attempt(Files, (files) => files.size(Paths.get("\u0000"))).pipe(
    Effect.exit,
    Effect.map((exit) => Exit.isFailure(exit) && Cause.hasDies(exit.cause) ? "defect" : "failure"),
  );
  // A resource is closed with its Scope: reading afterwards fails.
  const reader = yield* Effect.scoped(Jvm.acquire(Files, (files) => files.newBufferedReader(file)));
  const closed = yield* Jvm.attempt(reader, (open) => open.ready()).pipe(
    Effect.isFailure,
  );
  const jvm = `checked=${checked} unchecked=${unchecked} closed=${closed}`;
  // JS functions Java calls from other threads: an async task without a result, a supplier with one on
  // the common pool, and the callback the pool completes the future with.
  // `runTaskAsynchronously` takes a `Runnable` or a `Consumer`; GraalJS needs the overload named for a JS function.
  // GraalJS names an overload by its Java signature, a member the generated types do not have.
  const scheduler = Bukkit.getScheduler() as unknown as Record<string, (plugin: unknown, task: () => void) => unknown>;
  const asyncTask = yield* Effect.callback<string>((resume) => {
    scheduler["runTaskAsynchronously(org.bukkit.plugin.Plugin,java.lang.Runnable)"](plugin, () => resume(Effect.succeed(thread())));
  });
  const [supplied, then] = yield* Effect.callback<readonly [string, string]>((resume) => {
    CompletableFuture.supplyAsync(thread).thenAccept((name) => resume(Effect.succeed([name, thread()] as const)));
  });
  const threads = `async=${asyncTask} supplied=${supplied} then=${then}`;
  // A registry value through its generated Schema form and back, against the server's registry.
  const sound = fromJava("org.bukkit.Sound", Sound.ENTITY_PLAYER_LEVELUP);
  const roundTrip = toJava("org.bukkit.Sound", sound) === Sound.ENTITY_PLAYER_LEVELUP;
  const report = () => `probe ${host.getRevision()} primary=${Bukkit.isPrimaryThread()} dust=${dust} sound=${sound} ${roundTrip ? "same" : "different"} ${jvm} ${threads}`;

  // A WebSocket round trip to `url`: what the socket saw, in order, with the thread of its events.
  let webSocket = "none";
  const echo = (url: string) => {
    const socket = new WebSocket(url);
    const seen: string[] = [];
    socket.addEventListener("open", () => {
      seen.push(`open:${thread()}`);
      socket.send("ping");
      socket.send(new Uint8Array([1, 255]));
    });
    socket.addEventListener("message", (event) => {
      seen.push(typeof event.data === "string" ? `text:${event.data}` : `binary:${Array.join(Array.map(Array.fromIterable(new Uint8Array(event.data)), (byte) => `${byte}`), ",")}`);
      if (seen.length === 3) socket.close(1000, "done");
    });
    socket.addEventListener("close", (event) => {
      seen.push(`close:${event.code}:${thread()}`);
      webSocket = Array.join(seen, " ");
    });
  };

  // HTTP through Effect's FetchHttpClient on the prelude's fetch, as a game calls an API: a GET with query
  // parameters, a POST of JSON with a bearer token read from a file, a POST through a typed HttpApiClient, a
  // FormData POST, and a request that takes too long and is abandoned. What came back, with the thread each
  // answer arrived on.
  let fetched = "none";
  // The answer to the last request the connector signed for the probe (`probe-api`), with the thread it came on.
  let asked = "none";
  // And the body of that answer, which `probe-api-body` searches.
  let answeredBody = "";
  /** What the last `probe-instances` found: the network, then the instances listed through `Instances.layerSelf`. */
  let listed = "none";
  // The requests outlive the command that starts them, and end with the revision.
  const scope = yield* Effect.scope;
  const httpCalls = (base: string, tokenFile: string) =>
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const token = yield* Jvm.attempt(Files, (files) => files.readString(Paths.get(tokenFile))).pipe(Effect.map(String.trim));
      const hello = (yield* (yield* client.get(`${base}/hello`, { urlParams: { player: "Alex" } })).json) as { readonly player: string };
      const got = `get:${hello.player}:${thread()}`;
      const echoed = yield* client.execute(
        HttpClientRequest.post(`${base}/echo`).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.bodyJsonUnsafe({ player: "Sam" })),
      );
      const echo = (yield* echoed.json) as { readonly player: string; readonly authorization: string };
      const posted = `post:${echo.player}:${echo.authorization}:${thread()}`;
      const api = yield* HttpApiClient.make(ProbeApi, { baseUrl: base });
      const login = yield* api.logins.login({ payload: { player: "Alex" } });
      const typed = `api:${login.code}:${thread()}`;
      const form = new FormData();
      form.append("player", "Sam");
      form.append("note", "two\nlines");
      const formed = (yield* (yield* client.execute(HttpClientRequest.post(`${base}/form`).pipe(HttpClientRequest.bodyFormData(form)))).json) as {
        readonly player: string;
        readonly note: string;
      };
      const note = yield* stringLiteral(formed.note);
      const sentForm = `form:${formed.player}:${note}`;
      const abandoned = yield* client.get(`${base}/hang`).pipe(
        Effect.as("answered"),
        Effect.timeoutOrElse({ duration: "500 millis", orElse: () => Effect.succeed("abandoned") }),
      );
      fetched = `${got} ${posted} ${typed} ${sentForm} hang:${abandoned}`;
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.catchCause((cause) => Effect.sync(() => (fetched = `failed:${Cause.pretty(cause)}`))),
    );

  yield* Paper.on("org.bukkit.event.server.RemoteServerCommandEvent", (event) => {
    const command = event.getCommand();
    // An instance token for the audience, or why there is none.
    if (String.startsWith(command, "probe-token ")) {
      event.setCancelled(true);
      return Instance.token({ audience: String.slice(command, "probe-token ".length) }).pipe(
        Effect.match({ onFailure: (failure) => `token=${failure._tag}`, onSuccess: (token) => `token=${token}` }),
        Effect.map((reply) => event.getSender().sendMessage(reply)),
      );
    }
    // Which managed instance this server is, or why it is none.
    if (command === "probe-self") {
      event.setCancelled(true);
      return Instance.self.pipe(
        Effect.match({ onFailure: (failure) => `self=${failure._tag}`, onSuccess: (self) => `self=${self.name}:${self.generation}` }),
        Effect.map((reply) => event.getSender().sendMessage(reply)),
      );
    }
    if (command === "probe-api-result") {
      event.setCancelled(true);
      return Effect.sync(() => event.getSender().sendMessage(`api=${asked}`));
    }
    // Whether the body of the last answer contains the text after the command.
    if (String.startsWith(command, "probe-api-body ")) {
      event.setCancelled(true);
      const needle = String.slice(command, "probe-api-body ".length);
      return Effect.sync(() => event.getSender().sendMessage(`contains=${String.includes(needle)(answeredBody)}`));
    }
    if (command === "probe-instances-result") {
      event.setCancelled(true);
      return Effect.sync(() => event.getSender().sendMessage(`instances=${listed}`));
    }
    // The network's instances through the Instances service, as a game lists them: the network the connector names, and
    // how many instances the API listed, with the server's own key id among them.
    if (String.startsWith(command, "probe-instances ")) {
      event.setCancelled(true);
      const own = String.slice(command, "probe-instances ".length);
      listed = "waiting";
      const listing = Effect.gen(function* () {
        const network = yield* Instance.network;
        const instances = yield* Instances;
        const records = yield* instances.list({ matchLabels: { "minekube.com/platform": "paper" } });
        const itself = Array.some(records.instances, (record) => record.member?.id === own);
        return `${network}:${itself ? "itself" : "not itself"}:${thread()}`;
      }).pipe(
        Effect.provide(Instances.layerSelf),
        Effect.match({ onFailure: (failure) => failure._tag, onSuccess: (found) => found }),
        Effect.map((found) => {
          listed = found;
        }),
      );
      return Effect.andThen(Effect.forkIn(listing, scope), Effect.sync(() => event.getSender().sendMessage("instances=sent")));
    }
    // Long-polls of the network's list: eight at once take every place for them, a ninth is refused. Interrupted, they
    // give their places back at once, so eight more go out: how many of those were refused, then the ninth's failure.
    if (command === "probe-long-polls") {
      event.setCancelled(true);
      listed = "waiting";
      const polls = Effect.gen(function* () {
        const network = yield* Instance.network;
        const instances = yield* Instances;
        // A selector that picks nothing: no change of the network ends these polls before their 25 s.
        const { resourceVersion } = yield* instances.list({ matchLabels: { probe: "none" } });
        const poll = Instance.apiRequest({ method: "GET", path: `/v1/networks/${network}/instances?selector=probe%3Dnone&after=${resourceVersion}&wait=25` });
        const eight = () => Effect.forEach(Array.range(1, 8), () => Effect.forkChild(poll), { concurrency: 1 });
        const first = yield* eight();
        yield* Effect.sleep("200 millis");
        yield* Effect.forEach(first, Fiber.interrupt, { concurrency: 1 });
        const second = yield* eight();
        yield* Effect.sleep("200 millis");
        // A refused one ended at once; the others still wait for the API.
        const ended = Array.filter(second, (fiber) => fiber.pollUnsafe() !== undefined);
        const ninth = yield* Effect.match(poll, { onFailure: (failure) => `${failure._tag}:${failure.message}`, onSuccess: (answer) => `answered ${answer.status}` });
        yield* Effect.forEach(second, Fiber.interrupt, { concurrency: 1 });
        return `${ended.length}:${ninth}`;
      }).pipe(
        Effect.provide(Instances.layerSelf),
        Effect.match({ onFailure: (failure) => failure._tag, onSuccess: (found) => found }),
        Effect.map((found) => {
          listed = found;
        }),
      );
      return Effect.andThen(Effect.forkIn(polls, scope), Effect.sync(() => event.getSender().sendMessage("instances=sent")));
    }
    // A request to the Minekube API that the connector signs: its status (or why there is none) in `probe-api-result`.
    if (String.startsWith(command, "probe-api ")) {
      event.setCancelled(true);
      const [word, path = ""] = String.split(String.slice(command, "probe-api ".length), " ");
      const method = Array.findFirst(methods, (known) => known === word);
      if (method._tag === "None") return Effect.sync(() => event.getSender().sendMessage(`api=no method ${word}`));
      asked = "waiting";
      answeredBody = "";
      const asking = Instance.apiRequest({ method: method.value, path }).pipe(
        Effect.tap((answer) => Effect.sync(() => void (answeredBody = answer.body))),
        Effect.match({ onFailure: (failure) => failure._tag, onSuccess: (answer) => `${answer.status}:${thread()}` }),
        Effect.map((answer) => {
          asked = answer;
        }),
      );
      return Effect.andThen(Effect.forkIn(asking, scope), Effect.sync(() => event.getSender().sendMessage("api=sent")));
    }
    const [base = "", tokenFile = ""] = String.startsWith(command, "probe-fetch ") ? String.split(String.slice(command, "probe-fetch ".length), " ") : [];
    const calls = base === "" ? Effect.void : Effect.asVoid(Effect.forkIn(httpCalls(base, tokenFile), scope));
    return Effect.andThen(calls, Effect.sync(() => {
      if (!String.startsWith(command, "probe")) return;
      event.setCancelled(true);
      if (String.startsWith(command, "probe-websocket ")) echo(String.slice(command, "probe-websocket ".length));
      // A timer that holds the server thread for 15 ms, to show how the runtime reports a slow call.
      if (command === "probe-slow") {
        // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- the probe checks how the runtime reports a slow plain timer, which an Effect sleep would not be
        setTimeout(() => {
          const end = performance.now() + 15;
          while (performance.now() < end) {}
        }, 0);
      }
      event.getSender().sendMessage(
        command === "probe-mounted" ? `mounted=${mounted}` : command === "probe-counted" ? `counted=${counted}`
          : command === "probe-permission" ? `permission=${Bukkit.getCommandMap().getCommand(`${host.getId()}:guarded-probe`)?.getPermission() ?? "none"}` : command === "probe-heard" ? `heard=${heard}`
          : command === "probe-suggested" ? `suggested=${Array.join(Java.from(Bukkit.getCommandMap().tabComplete(event.getSender(), "tell-probe a b") ?? []), ",")}`
          : String.startsWith(command, "probe-websocket") ? `websocket=${webSocket}`
          : String.startsWith(command, "probe-fetch") ? `fetch=${fetched}` : report(),
      );
    }));
  });
  yield* Effect.forkScoped(Paper.mount(ProbeCounter, {}).pipe(Effect.provide(counterCommands)));

  // Paper pings on a network thread; the runtime must still run this on the server thread.
  yield* Paper.on("com.destroystokyo.paper.event.server.PaperServerListPingEvent", (event) =>
    Effect.sync(() => event.motd(Text.text(report()))));
}));
