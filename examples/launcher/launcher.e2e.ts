// The launcher from a player's view: a real Minecraft client joins the running dev server
// (`mk server`; the test installs the launcher on it), walks to the sign and right-clicks it. The client
// runs in a Minekube daemon started for the test, used through its API like `mk client` does; both
// sides are read from their recordings. Run with `bun run test:e2e` from the repo root.
// Local only: it needs the server and Java 25.
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Api } from "@minekube/cli/api";
import * as Daemon from "@minekube/cli/daemon";
import { defaultServer, installGame } from "@minekube/cli/dev";
import * as Build from "@minekube/alchemy/Build";
import * as Vite from "@minekube/alchemy/Vite";
import { devAddresses } from "@minekube/alchemy/DevSlot";
import { expect, test } from "bun:test";
import { Array, Clock, Effect, FileSystem, Layer, Path, Schema, Stream, String } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { HttpApiClient } from "effect/http-api";

const Entry = Schema.Struct({
  _tag: Schema.String,
  at: Schema.optional(Schema.Finite),
  message: Schema.optional(Schema.Struct({
    _tag: Schema.String,
    name: Schema.optional(Schema.String),
    rise: Schema.optional(Schema.Finite),
  })),
  commands: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.optional(Schema.String) }))),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

const Launched = Schema.TaggedStruct("Launched", { rise: Schema.Finite });
const decodeLaunched = Schema.decodeUnknownOption(Launched);

/** The Updates the server recorded in `directory` since `since`. */
const recordedSince = Effect.fn("recordedSince")(function* (directory: string, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = [];
  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    const text = yield* fs.readFileString(path.join(directory, name));
    for (const line of String.split(text, "\n")) {
      const entry = decodeEntry(line);
      if (entry._tag === "Some" && entry.value._tag === "Update" && (entry.value.at ?? 0) >= since) entries.push(entry.value);
    }
  }
  return entries;
});

/** A daemon on a free port for this test, and the HttpClient that reaches it. */
const daemon = HttpRouter.serve(Daemon.layer().pipe(Layer.provide([FetchHttpClient.layer, Digest.layerWebCrypto])), { disableLogger: true, disableListenLog: true }).pipe(
  Layer.provideMerge(BunHttpServer.layerTest),
);

const launched = Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = yield* Clock.currentTimeMillis;
  const project = import.meta.dir;
  // The launcher on the dev server, built as a deploy builds it: `mk dev` runs the stack's own servers, not this one.
  const serverDirectory = yield* defaultServer;
  const game = yield* Build.bundleOfClass({ main: path.join(project, "src/game.ts"), name: "launcher", platform: "paper" });
  yield* installGame(serverDirectory, "launcher", game);
  yield* Effect.addFinalizer(() => fs.remove(path.join(serverDirectory, "plugins/Minekube/games/launcher.js")).pipe(Effect.ignore));
  const bot = yield* Vite.bundle({ root: project, entry: path.join(project, "client/bot.ts"), prelude: "@minekube/client/prelude" });
  const api = yield* HttpApiClient.make(Api);
  const dev = yield* devAddresses;
  yield* api.clients.create({ payload: { name: "Bot", server: `localhost:${dev.server.port}`, bundles: { "launcher-bot": bot } } });

  // The bot's own recording in the client says how high it flew.
  const events = yield* api.clients.events({ params: { name: "Bot" } });
  const rise = yield* events.pipe(
    Stream.mapEffect((event) =>
      event._tag === "State" && (event.state === "exited" || event.state === "failed")
        ? Effect.die(new Error(`the client ${event.state} before the bot launched: ${event.message ?? event.exitCode}`))
        : Effect.succeed(event._tag === "Recorded" && event.frame._tag === "Update" ? decodeLaunched(event.frame.message) : undefined)
    ),
    Stream.filter((launch) => launch !== undefined && launch._tag === "Some"),
    Stream.runHead,
    Effect.flatMap((launch) => Effect.fromOption(launch)),
    Effect.map((launch) => launch.value.rise),
    Effect.timeout("3 minutes"),
  );
  yield* api.clients.remove({ params: { name: "Bot" } });

  // The server's recording of the game saw the same click from the same player and launched it.
  const server = path.join(serverDirectory, "plugins/Minekube/recordings/launcher");
  const recorded = yield* recordedSince(server, started);
  const clicks = Array.filter(recorded, (entry) => entry.message?._tag === "ClickedSign" && entry.message.name === "Bot");
  yield* Effect.sync(() => {
    expect(clicks).toHaveLength(1);
    expect(Array.map(clicks[0]?.commands ?? [], (command) => command.name)).toContain("launcher/Launch");
    expect(rise).toBeGreaterThan(3);
  });
}));

test("a player who right-clicks the sign is launched", () =>
  Effect.runPromise(launched.pipe(Effect.provide(daemon.pipe(Layer.provideMerge(BunServices.layer))))), 300_000);
