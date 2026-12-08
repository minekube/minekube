/**
 * `mk profile`: measures the dev server of the slot while a game runs, and shows where the time goes in the game's own
 * TypeScript. Everything goes through the daemon of the slot (`mk daemon`), which reaches the server's runtime; the
 * command starts nothing of its own. A profile is two files, the JVM's recording (`recording.jfr`: JIT, garbage
 * collection, threads, the Minekube events, for JDK Mission Control or `jfr print`) and the JS sampler's
 * `js.cpuprofile` (for Chrome DevTools or speedscope), which this command maps to the TypeScript the build's source map
 * names (`js.mapped.cpuprofile`).
 */
import { devAddresses } from "@minekube/vite/DevSlot";
import { Array, Console, Duration, Effect, FileSystem, Option, Path, Record, Redacted, Schema, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api, NoDevServer, type ProfileFileName, ProfileNeedsSecret, ProfileNotFound, type ProfileStatus, ProfilerRefused, type SavedProfile, secretHeader, type StartProfile } from "./api.ts";
import { localUrl } from "./addresses.ts";
import { readSecret } from "./daemon-secret.ts";
import { shownDefault } from "./help.ts";
import { jsonFlag, printJson } from "./output.ts";
import * as Project from "./project.ts";
import { type CpuProfile, CpuProfileJson, hottest, mapProfile, type Unmapped } from "./profile-map.ts";
import { inChosenSlot, slotFlag } from "./slot.ts";

class ProfileCommandFailed extends Schema.TaggedError<ProfileCommandFailed, { readonly brand: unique symbol }>()("ProfileCommandFailed", { message: Schema.String }) {}

/** What a command prints of a profile it fetched, and `--json` gives whole. */
export const Fetched = Schema.Struct({
  id: Schema.String,
  /** Where its files are, on this machine. */
  directory: Schema.String,
  files: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.Int })),
  /** The revision of each bundle its frames are of. */
  bundles: Schema.Record(Schema.String, Schema.String),
  /** The functions that were the innermost frame of most samples; empty without a sampler. */
  hottest: Schema.Array(Schema.Struct({ name: Schema.String, where: Schema.NullOr(Schema.String), samples: Schema.Int, share: Schema.Finite })),
  samples: Schema.Int,
  periodMillis: Schema.NullOr(Schema.Int),
  /** The bundles whose frames keep the generated code's names, and why. */
  unmapped: Schema.Array(Schema.Struct({ bundle: Schema.String, revision: Schema.String, reason: Schema.String })),
});
export type Fetched = typeof Fetched.Type;

/** The daemon of the command's slot, or the one `--daemon` names. */
const daemonFlag = Flag.String("daemon").pipe(
  Flag.optional,
  Flag.withMetavar("url"),
  shownDefault("the slot's daemon, 127.0.0.1:4775 in slot 0"),
  Flag.withDescription("The Minekube daemon (mk daemon) that reaches the dev server."),
);

const outFlag = Flag.String("out").pipe(
  Flag.optional,
  Flag.withMetavar("directory"),
  shownDefault(".minekube/profiles/<id> in the project"),
  Flag.withDescription("Where the profile's files go."),
);

/** The Profiles API of the daemon, with the secret that only this user's `mk` reads. */
const profiles = Effect.fn("profiles")(function* (daemon: Option.Option<string>) {
  const addresses = yield* devAddresses;
  const url = Option.getOrElse(daemon, () => `http://127.0.0.1:${addresses.daemon}`);
  const secret = yield* readSecret;
  if (Option.isNone(secret)) {
    return yield* ProfileCommandFailed.make({ message: `The daemon has not run in this Minekube home yet: start it with \`mk daemon\` (${localUrl(addresses.daemon)}).` });
  }
  const api = yield* HttpApiClient.make(Api, {
    baseUrl: url,
    transformClient: HttpClient.mapRequest(HttpClientRequest.setHeader(secretHeader, Redacted.value(secret.value))),
  });
  return { api: api.profiles, url, slot: addresses.slot };
});

/** The daemon's refusals and its absence, as what to do next. */
const explained = (url: string) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catch(effect, (error: E): Effect.Effect<never, E | ProfileCommandFailed> => {
    if (HttpClientError.isHttpClientError(error)) return Effect.fail(ProfileCommandFailed.make({ message: `No daemon at ${url}. Start it with \`mk daemon\` (mk dev starts it with its p key).` }));
    if (Schema.is(NoDevServer)(error)) return Effect.fail(ProfileCommandFailed.make({ message: `No dev server to profile: ${error.reason}. Start it with \`mk dev\` or \`mk server\`.` }));
    if (Schema.is(ProfilerRefused)(error)) return Effect.fail(ProfileCommandFailed.make({ message: `The dev server's runtime refused: ${error.reason}` }));
    if (Schema.is(ProfileNeedsSecret)(error)) return Effect.fail(ProfileCommandFailed.make({ message: `The daemon at ${url} answers only with its secret, in ${error.file}: run mk as the daemon's user, with its Minekube home.` }));
    if (Schema.is(ProfileNotFound)(error)) return Effect.fail(ProfileCommandFailed.make({ message: `The daemon saved no profile ${error.id}.` }));
    return Effect.fail(error);
  });

/** The daemon's file of profile `id`, its refusals as what to do next. */
const downloading = (api: Effect.Success<ReturnType<typeof profiles>>["api"], url: string, id: string) => (name: typeof ProfileFileName.Type) =>
  api.file({ params: { id, file: name } }).pipe(explained(url));

const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`);

/**
 * Downloads `saved` into `out` (`.minekube/profiles/<id>` in the project in the current directory), maps the sampler's
 * frames to the sources there, and returns what to tell of it.
 */
export const fetchInto = Effect.fn("fetchInto")(function* <E>(saved: SavedProfile, options: {
  /** Downloads one file of the profile, as the daemon holds it. */
  readonly file: (name: typeof ProfileFileName.Type) => Effect.Effect<Uint8Array, E>;
  readonly out: Option.Option<string>;
  /** The project whose build the frames are mapped by: the folder `mk` runs in. */
  readonly root?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(options.root ?? ".");
  const directory = Option.match(options.out, { onNone: () => path.join(root, ".minekube/profiles", saved.id), onSome: (out) => path.resolve(out) });
  yield* fs.makeDirectory(directory, { recursive: true });
  const files = yield* Effect.forEach(saved.files, ({ name }) =>
    Effect.gen(function* () {
      const bytes = yield* options.file(name);
      yield* fs.writeFile(path.join(directory, name), bytes);
      return { name, bytes: bytes.length };
    }), { concurrency: 1 });
  const sampled = Array.some(files, ({ name }) => name === "js.cpuprofile");
  if (!sampled) return { id: saved.id, directory, files, bundles: saved.bundles, hottest: [], samples: 0, periodMillis: null, unmapped: [] } satisfies Fetched;
  const text = yield* fs.readFileString(path.join(directory, "js.cpuprofile"));
  const raw = yield* Schema.decodeEffect(CpuProfileJson)(text).pipe(
    Effect.mapError((error) => ProfileCommandFailed.make({ message: `js.cpuprofile is none this CLI reads: ${error.message}` })),
  );
  const { profile, unmapped } = yield* mapProfile(raw, root).pipe(Effect.orDie);
  const mappedFile = path.join(directory, "js.mapped.cpuprofile");
  const encoded = yield* Schema.encodeEffect(CpuProfileJson)(profile).pipe(Effect.orDie);
  yield* fs.writeFileString(mappedFile, encoded);
  const top = hottest({ profile, root, limit: 10 });
  return {
    id: saved.id,
    directory,
    files: [...files, { name: "js.mapped.cpuprofile", bytes: encoded.length }],
    bundles: saved.bundles,
    hottest: Array.map(top.hottest, (hot) => ({ ...hot, share: top.total === 0 ? 0 : hot.samples / top.total })),
    samples: top.total,
    periodMillis: profile.minekube.periodMillis,
    unmapped,
  } satisfies Fetched;
});

export const describeProfile = Effect.fn("describeProfile")(function* (fetched: Fetched, json: boolean) {
  if (json) return yield* printJson(Fetched)(fetched);
  {
    const { id, directory, files, hottest: top, samples, periodMillis, unmapped } = fetched;
    yield* Console.log(`Profile ${id}, saved in ${directory}:`);
    for (const { name, bytes } of files) yield* Console.log(`  ${String.padEnd(22)(name)} ${size(bytes)}`);
    if (samples > 0) {
      yield* Console.log(`JavaScript, where the ${samples} samples (one per ${periodMillis} ms of the bundle thread's JS) landed, by the function they were in:`);
      for (const hot of top) yield* Console.log(`  ${String.padStart(6)(`${(hot.share * 100).toFixed(1)}%`)}  ${hot.name}${hot.where === null ? " (engine)" : `  ${hot.where}`}`);
    }
    if (samples === 0 && Array.some(files, ({ name }) => name === "js.cpuprofile")) yield* Console.log("No JavaScript ran while the sampler looked: do what you want to measure while it runs.");
    for (const { bundle, reason } of unmapped) yield* Console.log(`Not mapped to the sources, ${bundle}: ${reason}`);
    const named = Array.some(files, ({ name }) => name === "js.mapped.cpuprofile");
    const opening = Array.getSomes([
      named ? Option.some("Open js.mapped.cpuprofile in Chrome DevTools (Performance, Load profile) or on speedscope.app.") : Option.none(),
      Array.some(files, ({ name }) => name === "recording.jfr") ? Option.some("Open recording.jfr in JDK Mission Control or IntelliJ, or read it with `jfr summary` and `jfr print --events minekube.BundleCall`.") : Option.none(),
    ]);
    if (Array.isReadonlyArrayNonEmpty(opening)) yield* Console.log(Array.join(opening, "\n"));
  }
});

const startOptions = {
  settings: Flag.Literals("settings", ["default", "profile"]).pipe(
    Flag.optional,
    Flag.withDescription("The JVM recording's JFR settings: default, cheap enough to leave on, or profile, with more samples."),
  ),
  period: Flag.Int("period").pipe(Flag.optional, Flag.withMetavar("ms"), shownDefault("10"), Flag.withDescription("How often the sampler looks at the JS stacks.")),
  noJs: Flag.Boolean("no-js").pipe(Flag.withDefault(false), Flag.withDescription("Leave out the JS sampler: only the JVM's recording. Starting the sampler recompiles code that runs, which costs the server a minute of speed.")),
  noJfr: Flag.Boolean("no-jfr").pipe(Flag.withDefault(false), Flag.withDescription("Leave out the JVM's recording: only the JS sampler.")),
};

const startPayload = (options: { readonly settings: Option.Option<"default" | "profile">; readonly period: Option.Option<number>; readonly noJs: boolean; readonly noJfr: boolean }): StartProfile => ({
  ...(options.noJfr ? { jfr: false } : {}),
  ...(options.noJs ? { js: false } : {}),
  ...Option.match(options.settings, { onNone: () => ({}), onSome: (settings) => ({ settings }) }),
  ...Option.match(options.period, { onNone: () => ({}), onSome: (periodMillis) => ({ periodMillis }) }),
});

const slotOf = (slot: Option.Option<number>) => Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* Project.configIfAny(path.resolve(".")).pipe(Effect.map((project) => inChosenSlot(slot, project)));
});

/** What a running profile says of itself. */
const describeStatus = (status: ProfileStatus) =>
  Effect.gen(function* () {
    const { recording, sampler } = status;
    yield* Console.log(recording === null ? "JVM recording: off" : `JVM recording: on since ${recording.since}, ${recording.configuration} settings, the last ${recording.maxAgeSeconds / 60} minutes${recording.boot ? " (from the server's start)" : ""}`);
    yield* Console.log(sampler === null ? "JS sampler: off" : `JS sampler: on since ${sampler.since}, every ${sampler.periodMillis} ms`);
    yield* Console.log(`Bundles: ${Array.join(Array.map(Record.toEntries(status.bundles), ([id, revision]) => `${id} (${revision})`), ", ") || "none"}`);
    if (status.cpuClockResolutionNanos !== null && status.cpuClockResolutionNanos > 1_000_000) {
      yield* Console.log(`The thread CPU clock moves in steps of ${status.cpuClockResolutionNanos / 1_000_000} ms here: a call's CPU time says little.`);
    }
  });

const statusCommand = Command.make("status", { daemon: daemonFlag, slot: slotFlag, json: jsonFlag }, ({ daemon, slot, json }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const status = yield* api.status().pipe(explained(url));
    if (json) return yield* printJson(Schema.Unknown)(status);
    yield* describeStatus(status);
  }))),
).pipe(
  Command.withShortDescription("What the dev server's runtime profiles now"),
  Command.withDescription("Shows whether the dev server's JVM recording and JS sampler run, and the revision of each bundle a profile's frames would be of."),
);

const startCommand = Command.make("start", { ...startOptions, daemon: daemonFlag, slot: slotFlag, json: jsonFlag }, ({ daemon, slot, json, ...options }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const status = yield* api.start({ payload: startPayload(options) }).pipe(explained(url));
    if (json) return yield* printJson(Schema.Unknown)(status);
    yield* describeStatus(status);
    yield* Console.log("Do what you want to measure, then `mk profile stop`.");
    if (status.sampler !== null) yield* Console.log("The sampler recompiles the code that runs: the server is slower for a minute after it starts and after it stops.");
  }))),
).pipe(
  Command.withShortDescription("Start profiling the dev server"),
  Command.withDescription(
    "Starts the dev server's JVM recording (JFR, unless it runs already as a ring) and the sampler of the bundles' JS. Both run until mk profile stop.",
  ),
);

const stopCommand = Command.make("stop", { out: outFlag, daemon: daemonFlag, slot: slotFlag, json: jsonFlag }, ({ out, daemon, slot, json }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const saved = yield* api.stop().pipe(explained(url));
    const fetched = yield* fetchInto(saved, { file: downloading(api, url, saved.id), out });
    yield* describeProfile(fetched, json);
  }))),
).pipe(
  Command.withShortDescription("Stop profiling and fetch the profile"),
  Command.withDescription("Ends what mk profile start began, and downloads the profile to .minekube/profiles/<id> (or --out), with the JS frames mapped to your TypeScript."),
);

const snapshotCommand = Command.make("snapshot", { out: outFlag, daemon: daemonFlag, slot: slotFlag, json: jsonFlag }, ({ out, daemon, slot, json }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const saved = yield* api.snapshot().pipe(explained(url));
    const fetched = yield* fetchInto(saved, { file: downloading(api, url, saved.id), out });
    yield* describeProfile(fetched, json);
  }))),
).pipe(
  Command.withShortDescription("Save what the dev server recorded, without stopping"),
  Command.withDescription(
    "Saves the last minutes the dev server's ring recording holds (it runs from the start with mk server --profile or profile.ring in vite.config.ts, or since mk profile start), " +
      "and the sampler's samples so far, and fetches them. Both go on.",
  ),
);

const fetchCommand = Command.make("fetch", {
  id: Argument.String("id").pipe(Argument.optional),
  out: outFlag,
  daemon: daemonFlag,
  slot: slotFlag,
  json: jsonFlag,
}, ({ id, out, daemon, slot, json }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const saved = yield* Option.match(id, {
      onSome: (given) => api.get({ params: { id: given } }).pipe(explained(url)),
      onNone: () =>
        api.list().pipe(
          explained(url),
          Effect.flatMap((all) => Effect.fromOption(Array.head(all)).pipe(
            Effect.mapError(() => ProfileCommandFailed.make({ message: "The daemon saved no profile yet: mk profile run measures one." })),
          )),
        ),
    });
    const fetched = yield* fetchInto(saved, { file: downloading(api, url, saved.id), out });
    yield* describeProfile(fetched, json);
  }))),
).pipe(
  Command.withShortDescription("Download a saved profile, mapped to the sources"),
  Command.withDescription("Downloads a profile the daemon saved (the newest without an id) to .minekube/profiles/<id> or --out, and maps the sampler's frames to the TypeScript of the project in this folder."),
);

const runCommand = Command.make("run", {
  ...startOptions,
  seconds: Flag.Int("seconds").pipe(Flag.withDefault(15), Flag.withDescription("How long to profile.")),
  out: outFlag,
  daemon: daemonFlag,
  slot: slotFlag,
  json: jsonFlag,
}, ({ seconds, out, daemon, slot, json, ...options }) =>
  Effect.flatMap(slotOf(slot), (inSlot) => inSlot(Effect.gen(function* () {
    const { api, url } = yield* profiles(daemon);
    const started = yield* api.start({ payload: startPayload(options) }).pipe(explained(url));
    // Said on stderr, so --json keeps stdout for the one JSON document.
    yield* Console.error(`Profiling the dev server for ${seconds} s${started.sampler === null ? "" : ` (JS every ${started.sampler.periodMillis} ms)`}: do what you want to measure now.`);
    yield* Effect.sleep(Duration.seconds(seconds));
    const saved = yield* api.stop().pipe(explained(url));
    const fetched = yield* fetchInto(saved, { file: downloading(api, url, saved.id), out });
    yield* describeProfile(fetched, json);
  }))),
).pipe(
  Command.withShortDescription("Profile the dev server and show where the time goes"),
  Command.withDescription(
    "Starts the JVM recording and the JS sampler, waits --seconds while you play, reload a bundle or trigger what is slow, stops, downloads the profile and prints the functions " +
      "that took most of the JS time, with the TypeScript names the build's source map gives. The one command to measure with.",
  ),
  Command.withExamples([
    { command: "mk profile run", description: "Profile for 15 seconds, then show the hottest functions" },
    { command: "mk profile run --seconds 40 --period 1", description: "Profile a long reload, looking every millisecond" },
    { command: "mk profile snapshot", description: "Save the last minutes of a server started with --profile" },
  ]),
);

export const profileCommand = Command.make("profile").pipe(
  Command.withShortDescription("Measure the dev server: where a game's time goes"),
  Command.withDescription(
    "Profiles the dev server of the slot (mk server, mk dev) through its daemon: the JVM's JFR recording (JIT, garbage collection, threads, slow calls) and a sampler of the bundles' JS, " +
      "with frames mapped to your TypeScript. Use it instead of guessing, when a slow-call warning shows, a handler, tick or render feels slow, or before a deploy of something heavy.",
  ),
  Command.withSubcommands([runCommand, startCommand, stopCommand, snapshotCommand, fetchCommand, statusCommand]),
);

export type { CpuProfile, Unmapped };
