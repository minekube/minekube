import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { demoGames } from "./demo-games";
import { Recording, replay } from "./replay";

const command = Command.make("replay", {
  file: Argument.String("recording"),
  through: Flag.Int("through").pipe(Flag.optional),
}, Effect.fn(function* ({ file, through }) {
  const fs = yield* FileSystem.FileSystem;
  const json = yield* fs.readFileString(file);
  const recording = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Recording))(json);
  const handlers = demoGames[recording.game];
  const result = yield* replay(recording, handlers, Option.getOrUndefined(through));
  yield* Console.log(
    `${recording.game}: ${result.compared} plans matched, ${result.withoutPlan} events without a recorded plan, ` +
    `${result.dropped} events evicted before export.`,
  );
}));

Command.run(command, { version: "0.1.0" }).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
