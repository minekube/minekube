/**
 * The daemon's part of `mk profile`: it reaches the loopback endpoint of the slot's dev server (`Control` in
 * runtime-core) with the token `mk server` left for it, starts and ends what the runtime profiles, and keeps what comes
 * back as profiles in the slot's `profiles` directory of the Minekube home. The runtime has no state of the daemon's.
 */
import { devAddresses, devDirectoriesIn } from "@minekube/alchemy/DevSlot";
import { Array, Clock, Context, DateTime, Effect, FileSystem, Layer, Option, Order, Path, Redacted, Schema, String } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { type NoDevServer, NoDevServer as NoDevServerError, ProfileFileName, ProfileId, ProfilerRefused, ProfileNotFound, ProfileStatus, type SavedProfile, type StartProfile } from "./api.ts";
import { home } from "./installation.ts";
import { controlTokenFile } from "./profiler-control.ts";

/** Where the slot's dev server listens for the profiler, and where its profiles are kept. */
export class DevServer extends Context.Service<DevServer, {
  /** The endpoint's address, with the token of the server that runs now; none while no server of this slot wrote one. */
  readonly control: Effect.Effect<Option.Option<{ readonly url: string; readonly token: Redacted.Redacted<string> }>>;
  /** The directory of the profiles. */
  readonly profiles: string;
}>()("@minekube/cli/profiles/DevServer") {}

/** The dev server of the slot MINEKUBE_DEV_SLOT names, as `mk server` starts it. */
export const devServer = Layer.effect(DevServer, Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const addresses = yield* devAddresses;
  const { profiles } = yield* Effect.flatMap(home, devDirectoriesIn);
  return DevServer.of({
    profiles,
    // Read for each request: a server started again has a new token.
    control: fs.readFileString(controlTokenFile(profiles)).pipe(
      Effect.map((token) => String.trim(token)),
      Effect.option,
      Effect.map(Option.filter((token) => token !== "")),
      Effect.map(Option.map((token) => ({ url: `http://127.0.0.1:${addresses.control}`, token: Redacted.make(token) }))),
    ),
  });
}));

const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(ProfileStatus));

const decoder = new TextDecoder();

/** One request to the runtime's endpoint; its refusals, and no answer at all, as the errors of the API. */
const ask = Effect.fn("ask")(function* (method: "GET" | "POST" | "DELETE", path: string) {
  const server = yield* DevServer;
  const client = yield* HttpClient.HttpClient;
  const control = yield* server.control;
  if (Option.isNone(control)) return yield* NoDevServerError.make({ reason: "no dev server of this slot has started: mk server, or mk dev's first server, leaves the token of its profiler endpoint when it does" });
  const request = HttpClientRequest.make(method)(`${control.value.url}${path}`).pipe(
    HttpClientRequest.setHeader("authorization", `Bearer ${Redacted.value(control.value.token)}`),
  );
  const response = yield* client.execute(request).pipe(
    Effect.mapError(() => NoDevServerError.make({ reason: `nothing answers at ${control.value.url}: the dev server is not running, or runs without the profiler endpoint (an older runtime, or mk server and mk dev on the same slot, whose one endpoint the first took)` })),
  );
  const body = yield* response.arrayBuffer.pipe(
    Effect.mapBoth({
      onSuccess: (buffer) => new Uint8Array(buffer),
      onFailure: () => NoDevServerError.make({ reason: `the answer from ${control.value.url} was cut short` }),
    }),
  );
  if (response.status === 401) return yield* NoDevServerError.make({ reason: "the dev server refused the token: it started again after the token file was read (try again), or mk server and mk dev run on the same slot, whose one endpoint and token file are the first's (run one per slot)" });
  if (response.status !== 200) return yield* ProfilerRefused.make({ reason: `${response.status}: ${decoder.decode(body)}` });
  return body;
});

export const status: Effect.Effect<ProfileStatus, NoDevServer | ProfilerRefused, DevServer | HttpClient.HttpClient> = Effect.gen(function* () {
  const answer = yield* ask("GET", "/profile");
  return yield* decodeStatus(decoder.decode(answer)).pipe(Effect.mapError((error) => ProfilerRefused.make({ reason: `the runtime's status is none this CLI reads: ${error.message}` })));
});

export const start = Effect.fn("startProfile")(function* (options: StartProfile) {
  const before = yield* status;
  const startsRecording = options.jfr !== false && before.recording === null;
  if (startsRecording) {
    yield* ask("POST", `/profile/recording?settings=${options.settings ?? "default"}`);
  }
  if (options.js !== false) {
    // A sampler that runs already refuses: the recording this call started is not left running for nothing.
    yield* ask("POST", `/profile/sampler?period=${options.periodMillis ?? 10}`).pipe(
      Effect.tapError(() => (startsRecording ? Effect.ignore(ask("DELETE", "/profile/recording")) : Effect.void)),
    );
  }
  return yield* status;
});

/** `20261208-031542`: the second a profile was saved in, UTC. */
const idAt = (millis: number) => String.replaceAll("T", "-")(String.replaceAll(/[-:]/g, "")(String.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(millis)))));

const BundlesFile = Schema.fromJsonString(Schema.Struct({ bundles: Schema.Record(Schema.String, Schema.String) }));
const encodeBundles = Schema.encodeEffect(BundlesFile);
const decodeBundles = Schema.decodeUnknownEffect(BundlesFile);

/**
 * A new profile with the revisions its files are of: its directory is made and `bundles.json` written, and each file
 * is saved as it arrives (`put`), so one that fails to come leaves the ones before it saved.
 */
const create = Effect.fn("createProfile")(function* (bundles: ProfileStatus["bundles"]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* DevServer;
  const now = yield* Clock.currentTimeMillis;
  // The second is the id; two in a second get a number.
  const taken = yield* fs.readDirectory(server.profiles).pipe(Effect.orElseSucceed(() => Array.empty<string>()));
  const base = idAt(now);
  const id = Array.contains(taken, base) ? `${base}-${Array.length(Array.filter(taken, String.startsWith(base))) }` : base;
  const directory = path.join(server.profiles, id);
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
  const bundlesJson = yield* encodeBundles({ bundles }).pipe(Effect.orDie);
  yield* fs.writeFileString(path.join(directory, "bundles.json"), bundlesJson).pipe(Effect.orDie);
  const put = (name: typeof ProfileFileName.Type, content: Uint8Array) => Effect.orDie(fs.writeFile(path.join(directory, name), content));
  return { id, put };
});

const known = Schema.is(ProfileFileName);

/** The saved profile `id`. */
export const describe = Effect.fn("describeProfile")(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const server = yield* DevServer;
  const directory = path.join(server.profiles, id);
  const exists = Schema.is(ProfileId)(id) && (yield* fs.exists(directory).pipe(Effect.orDie));
  if (!exists) return yield* ProfileNotFound.make({ id });
  const names = yield* fs.readDirectory(directory).pipe(Effect.orDie);
  const files = yield* Effect.forEach(Array.filter(names, known), (name) =>
    Effect.map(fs.stat(path.join(directory, name)), (info) => ({ name, bytes: Number(info.size) })), { concurrency: 1 }).pipe(Effect.orDie);
  const bundles = yield* fs.readFileString(path.join(directory, "bundles.json")).pipe(
    Effect.flatMap(decodeBundles),
    Effect.map(({ bundles }) => bundles),
    Effect.orElseSucceed(() => ({})),
  );
  return { id, directory, bundles, files: Array.sort(files, Order.mapInput(Order.String, (file: { readonly name: string }) => file.name)) } satisfies SavedProfile;
});

/** Every saved profile, the newest first. */
export const list = Effect.fn("listProfiles")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const server = yield* DevServer;
  const ids = yield* fs.readDirectory(server.profiles).pipe(Effect.orElseSucceed(() => Array.empty<string>()));
  const profiles = yield* Effect.forEach(Array.filter(ids, Schema.is(ProfileId)), (id) => Effect.option(describe(id)), { concurrency: 1 });
  return Array.sort(Array.getSomes(profiles), Order.flip(Order.mapInput(Order.String, (profile: SavedProfile) => profile.id)));
});

/** The bytes of a file of the profile `id`. */
export const file = Effect.fn("profileFile")(function* (id: string, name: typeof ProfileFileName.Type) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* describe(id);
  if (!Array.some(profile.files, (each) => each.name === name)) return yield* ProfileNotFound.make({ id: `${id}/${name}` });
  return yield* fs.readFile(path.join(profile.directory, name)).pipe(Effect.orDie);
});

/**
 * Ends the profile that runs and keeps what it gathered: the sampler stops and gives its `.cpuprofile`; the recording
 * is written whole, and stopped unless the server started it as its ring. Each file is saved as it arrives: the
 * sampler's samples are gone from the server once it answered, so a recording that then fails leaves them saved.
 */
export const stop = Effect.fn("stopProfile")(function* () {
  const current = yield* status;
  if (current.recording === null && current.sampler === null) return yield* ProfilerRefused.make({ reason: "Nothing is profiling: start it with mk profile start" });
  const saving = yield* create(current.bundles);
  if (current.sampler !== null) {
    const js = yield* ask("DELETE", "/profile/sampler");
    yield* saving.put("js.cpuprofile", js);
  }
  if (current.recording !== null) {
    const jfr = yield* (current.recording.boot ? ask("POST", "/profile/recording/snapshot") : ask("DELETE", "/profile/recording"));
    yield* saving.put("recording.jfr", jfr);
  }
  return yield* Effect.orDie(describe(saving.id));
});

/** Saves what the recording holds, its last minutes, and what the sampler has so far; both go on. */
export const snapshot = Effect.fn("snapshotProfile")(function* () {
  const current = yield* status;
  if (current.recording === null && current.sampler === null) {
    return yield* ProfilerRefused.make({ reason: "Nothing is recording: start the server with mk server --profile, or run mk profile start" });
  }
  const saving = yield* create(current.bundles);
  if (current.sampler !== null) {
    const js = yield* ask("POST", "/profile/sampler/snapshot");
    yield* saving.put("js.cpuprofile", js);
  }
  if (current.recording !== null) {
    const jfr = yield* ask("POST", "/profile/recording/snapshot");
    yield* saving.put("recording.jfr", jfr);
  }
  return yield* Effect.orDie(describe(saving.id));
});
