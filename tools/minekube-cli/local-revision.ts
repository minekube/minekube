import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Digest } from "effect/crypto";

const RevisionId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Revision = Schema.fromJsonString(Schema.Struct({
  format: Schema.Literal(1),
  placement: Schema.Literal("server-sync"),
  sha256: RevisionId,
  bundle: Schema.NonEmptyString,
}));
const maxBundleBytes = 2 * 1024 * 1024;
const encoder = new TextEncoder();

const bundleHash = Effect.fn(function* (bundle: string) {
  const bytes = encoder.encode(bundle);
  if (bytes.length > maxBundleBytes) {
    return yield* Effect.fail(new Error(`Local bundle exceeds ${maxBundleBytes} bytes`));
  }
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, bytes);
});

const writeIfChanged = Effect.fn(function* (destination: string, value: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const previous = yield* fs.readFileString(destination).pipe(Effect.option);
  if (previous._tag === "Some" && previous.value === value) return;
  yield* Effect.scoped(Effect.gen(function* () {
    const temporary = yield* fs.makeTempFileScoped({ directory: path.dirname(destination), prefix: ".minekube-" });
    yield* fs.writeFileString(temporary, value);
    yield* fs.rename(temporary, destination);
  }));
});

const storeOption = Flag.String("store").pipe(Flag.withDescription("Directory for published local revisions."));

const publish = Command.make("publish", {
  entry: Argument.String("entry"),
  store: storeOption,
}, Effect.fn(function* ({ entry, store }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const build = yield* Effect.tryPromise(() => Bun.build({
    entrypoints: [path.resolve(entry)],
    target: "browser",
    format: "iife",
    minify: true,
  }));
  const [artifact] = build.outputs;
  if (!build.success || build.outputs.length !== 1 || artifact?.kind !== "entry-point") {
    return yield* Effect.fail(new Error("A local revision must bundle to one JavaScript entry point"));
  }
  const bundle = yield* Effect.tryPromise(() => artifact.text());
  const sha256 = yield* bundleHash(bundle);
  const manifest = yield* Schema.encodeEffect(Revision)({ format: 1, placement: "server-sync", sha256, bundle });
  yield* fs.makeDirectory(store, { recursive: true });
  yield* writeIfChanged(path.resolve(store, `${sha256}.json`), `${manifest}\n`);
  yield* Console.log(sha256);
}));

const activate = Command.make("activate", {
  revision: Argument.String("revision"),
  store: storeOption,
  bundle: Flag.String("bundle").pipe(Flag.withDescription("Path configured as MINEKUBE_GAMES_LOCAL_BUNDLE in Paper.")),
}, Effect.fn(function* ({ revision, store, bundle }) {
  const sha256 = yield* Schema.decodeUnknownEffect(RevisionId)(revision);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const json = yield* fs.readFileString(path.resolve(store, `${sha256}.json`));
  const manifest = yield* Schema.decodeUnknownEffect(Revision)(json);
  if (manifest.sha256 !== sha256 || (yield* bundleHash(manifest.bundle)) !== sha256) {
    return yield* Effect.fail(new Error(`Local revision ${sha256} failed its content hash check`));
  }
  yield* writeIfChanged(path.resolve(bundle), manifest.bundle);
  yield* Console.log(`Assigned ${sha256}. Paper activates it at the next local event after loading.`);
}));

export const revisionCommand = Command.make("revision").pipe(
  Command.withDescription("Publish and activate bundles for a locally managed game server."),
  Command.withSubcommands([publish, activate]),
);
