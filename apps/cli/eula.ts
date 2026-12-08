/**
 * The Minecraft EULA, which every Paper server needs accepted: a person accepts it once on this machine, at a prompt
 * that defaults to no or with `--accept-eula`, and the Minekube home remembers when; `mk server` and `mk dev` honor it.
 * An agent or a pipe is never asked: it passes `--accept-eula`, once the person agreed.
 */
import { Console, DateTime, Effect, FileSystem, Path, Schema } from "effect";
import { Command, Prompt } from "effect/cli";
import { home } from "./installation.ts";
import { Output, styles } from "./output.ts";

export const eulaUrl = "https://aka.ms/MinecraftEULA";

const Acceptance = Schema.fromJsonString(Schema.Struct({ acceptedAt: Schema.String, url: Schema.String }));

const acceptanceFile = Effect.map(Effect.all([home, Path.Path], { concurrency: 1 }), ([directory, path]) => path.join(directory, "eula.json"));

/** Whether the EULA was accepted on this machine. */
export const eulaAccepted = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* acceptanceFile;
  return yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
});

/** Remembers that the EULA was accepted now. */
const remember = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* acceptanceFile;
  const now = yield* DateTime.now;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const json = yield* Schema.encodeEffect(Acceptance)({ acceptedAt: DateTime.formatIso(now), url: eulaUrl });
  yield* fs.writeFileString(file, `${json}\n`);
});

/**
 * Whether servers may start: `--accept-eula` (remembered from then on), an acceptance remembered on this machine, or a
 * person's yes at the prompt. No without a terminal to ask at, or for a no.
 */
export const ensureEula = Effect.fn("ensureEula")(function* (flag: boolean) {
  if (flag) {
    if (!(yield* eulaAccepted)) yield* remember;
    return true;
  }
  if (yield* eulaAccepted) return true;
  const output = yield* Output;
  if (!output.interactive) return false;
  yield* Console.log(`Minecraft servers need you to accept the Minecraft EULA: ${eulaUrl}`);
  const yes = yield* Prompt.Confirm({ message: "Accept it?", initial: false });
  if (!yes) return false;
  yield* remember;
  yield* Console.log(styles(output.color).dim("Accepted on this machine; mk eula revoke takes it back."));
  return true;
});

/** What to say when servers do not start for want of the EULA. */
export const eulaMissing = `No server starts until you accept the Minecraft EULA (${eulaUrl}): pass --accept-eula, or run mk eula accept.`;

const accept = Command.make("accept", {}, () =>
  Effect.gen(function* () {
    yield* ensureEula(true);
    yield* Console.log(`Accepted the Minecraft EULA (${eulaUrl}) on this machine: mk server and mk dev start servers without asking.`);
  })).pipe(
  Command.withShortDescription("Accept the Minecraft EULA on this machine"),
  Command.withDescription(`Accept the Minecraft EULA (${eulaUrl}) once for this machine; mk server and mk dev honor it. The Minekube home remembers when.`),
);

/** Forgets the acceptance on this machine; whether there was one. */
export const forgetEula = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* acceptanceFile;
  if (!(yield* eulaAccepted)) return false;
  yield* fs.remove(file);
  return true;
});

const revoke = Command.make("revoke", {}, () =>
  Effect.gen(function* () {
    if (!(yield* forgetEula)) return yield* Console.log("The Minecraft EULA is not accepted on this machine.");
    yield* Console.log("Took back the acceptance of the Minecraft EULA: mk server and mk dev ask again. Servers created before keep their eula.txt.");
  })).pipe(
  Command.withShortDescription("Take back the acceptance of the Minecraft EULA"),
  Command.withDescription("Forget that the Minecraft EULA was accepted on this machine, so mk server and mk dev ask again."),
);

export const eulaCommand = Command.make("eula").pipe(
  Command.withShortDescription("Accept the Minecraft EULA, or take it back"),
  Command.withDescription(`Every Paper server needs the Minecraft EULA (${eulaUrl}) accepted. mk asks a person once; this accepts it or takes it back.`),
  Command.withSubcommands([accept, revoke]),
);
