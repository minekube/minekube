import * as Snapshot from "@minekube/view/Snapshot";
import { Config, Console, Effect, Redacted, Schedule, Stream, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpApiClient } from "effect/http-api";
import { Socket } from "effect/socket";
import { Api, defaultDaemon } from "./api.ts";

/**
 * Sends the world stream of a client in the daemon to a relay (`infra`, a Cloudflare Worker), where
 * anyone with the link watches it. Only while someone watches: the relay says `watched`, and this
 * sends what a late viewer needs (`Snapshot`, kept here all along), then lines as they come, until
 * it says `unwatched`. Meanwhile a `ping` every 30 seconds keeps the connection, which Cloudflare
 * answers without waking the relay.
 */
const share = Effect.fn("share")(function* (name: string, relay: string, key: Redacted.Redacted<string>, daemon: string) {
  const api = yield* HttpApiClient.make(Api, { baseUrl: daemon });
  const snapshot = Snapshot.make();
  let send: (message: string) => Effect.Effect<void, Socket.SocketError> = () => Effect.void;

  const publish = Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(`${String.replace(relay, /^http/, "ws")}/streams/${encodeURIComponent(name)}/publish`, {
      headers: { authorization: `Bearer ${Redacted.value(key)}` },
    });
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    const watched = snapshot.lines.pipe(
      Effect.orDie,
      Effect.flatMap((lines) => Effect.forEach(Snapshot.messages(lines), (message) => writer.write(message), { concurrency: 1, discard: true })),
      Effect.andThen(Effect.sync(() => (send = (message) => writer.write(message)))),
      Effect.andThen(Console.log(`${name}: watched`)),
    );
    const unwatched = Effect.sync(() => (send = () => Effect.void)).pipe(Effect.andThen(Console.log(`${name}: nobody watches, sending nothing`)));
    yield* Console.log(`Sharing ${name}: ${relay}/watch?stream=${encodeURIComponent(name)}`);
    yield* writer.write("ping").pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkScoped);
    return yield* reader.pull.pipe(
      Effect.flatMap((messages) => Effect.forEach(messages, (message) => message === "watched" ? watched : message === "unwatched" ? unwatched : Effect.void, { concurrency: 1, discard: true })),
      Effect.forever,
    );
  }).pipe(
    Effect.scoped,
    Effect.tapCause(() => Effect.sync(() => (send = () => Effect.void))),
    Effect.tapError((error) => Console.log(`Relay connection lost (${error.name}: ${error.message}), connecting again`)),
    Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])),
  );
  yield* Effect.forkScoped(publish);

  yield* Stream.unwrap(api.clients.world({ params: { name } })).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.groupedWithin(10_000, "50 millis"),
    Stream.runForEach((lines) =>
      Effect.gen(function* () {
        for (const line of lines) yield* Effect.orDie(snapshot.add(line));
        yield* Effect.forEach(Snapshot.messages(lines), (message) => send(message).pipe(Effect.ignore), { concurrency: 1, discard: true });
      })
    ),
  );
}, Effect.scoped);

export const shareCommand = Command.make("share", {
  name: Argument.String("client").pipe(Argument.withDescription("The client in the daemon whose world stream to share.")),
  relay: Flag.String("relay").pipe(
    Flag.withFallbackConfig(Config.String("MINEKUBE_RELAY")),
    Flag.withDescription("The relay's URL (`bun run deploy` in infra prints it); or MINEKUBE_RELAY."),
  ),
  daemon: Flag.String("daemon").pipe(Flag.withDefault(defaultDaemon), Flag.withDescription("The Minekube daemon (`mk daemon`) that runs the client.")),
}, ({ name, relay, daemon }) =>
  Effect.gen(function* () {
    const key = yield* Config.Redacted("MINEKUBE_PUBLISH_KEY");
    yield* share(name, String.replace(relay, /\/$/, ""), key, daemon);
  })
).pipe(Command.withDescription("Share a client's world stream on the relay, so a browser anywhere can watch it. Needs MINEKUBE_PUBLISH_KEY, the key the relay was deployed with."));
