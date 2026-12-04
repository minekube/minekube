// The launcher from a player's view: a real Minecraft client (`mk client`) joins the running dev
// server (`mk server`, with `mk dev examples/launcher`), walks to the sign and right-clicks it.
// Run with `bun run test:e2e` from the repo root. Local only: it needs the server and Java 25.
import { BunServices } from "@effect/platform-bun";
import { launchClient } from "@minekube/cli/client";
import { buildBundle, defaultServer } from "@minekube/cli/dev";
import { expect, test } from "bun:test";
import { Data, Effect, FileSystem, Path, Schedule, Schema } from "effect";
import { Digest } from "effect/crypto";
import { FetchHttpClient } from "effect/http";

const Entry = Schema.Struct({
  _tag: Schema.String,
  at: Schema.optional(Schema.Number),
  message: Schema.optional(Schema.Struct({ _tag: Schema.String, name: Schema.optional(Schema.String) })),
  commands: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.optional(Schema.String) }))),
});
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));

class Waiting extends Data.TaggedError("Waiting")<{ readonly message: string }> {}

/** The launcher's recorded Updates since `since`, from the game's recordings on the server. */
const recordedSince = Effect.fn("recordedSince")(function* (since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(yield* defaultServer, "plugins/MinekubeGames/recordings/launcher");
  const entries = [];
  for (const name of yield* fs.readDirectory(directory)) {
    for (const line of (yield* fs.readFileString(path.join(directory, name))).split("\n")) {
      const entry = decodeEntry(line);
      if (entry._tag === "Some" && entry.value._tag === "Update" && (entry.value.at ?? 0) >= since) entries.push(entry.value);
    }
  }
  return entries;
});

const launched = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = Date.now();
  const project = import.meta.dir;
  const bot = yield* buildBundle(project, path.join(project, "client/bot.ts"), "@minekube/client/prelude");
  const client = yield* launchClient({ name: "Bot", server: "localhost:25569", bundles: { "launcher-bot": bot } });

  // The bot logs how high it flew, or the client runtime logs why the bot failed.
  const rise = yield* fs.readFileString(client.log).pipe(
    Effect.flatMap((log) => {
      const failure = log.split("\n").find((line) => /launcher-bot\b.*(failed|rejected)/.test(line));
      if (failure !== undefined) return Effect.die(new Error(failure));
      const result = /\[launcher-bot\] rise=([\d.]+)/.exec(log);
      return result === null ? Effect.fail(new Waiting({ message: "no result from the bot yet" })) : Effect.succeed(Number(result[1]));
    }),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 180 }),
  );

  // The server saw the same click from the same player and launched it.
  const clicks = (yield* recordedSince(started)).filter((entry) => entry.message?._tag === "ClickedSign" && entry.message.name === "Bot");
  yield* Effect.sync(() => {
    expect(clicks).toHaveLength(1);
    expect(clicks[0]?.commands?.map((command) => command.name)).toContain("launcher/Launch");
    expect(rise).toBeGreaterThan(3);
  });
});

test("a player who right-clicks the sign is launched", () =>
  Effect.runPromise(launched.pipe(Effect.scoped, Effect.provide([Digest.layerWebCrypto, FetchHttpClient.layer, BunServices.layer]))), 300_000);
