/**
 * Paper and Velocity as PaperMC's download service (Fill) offers them: the versions, the builds of each, and each
 * build's jar with its SHA-256. The dev servers run these jars and `mk types` generates a project's types from them,
 * for the version the project names (docs/projects.md, "Plattform-Versionen").
 */
import { PlatformVersion } from "@minekube/network/Registry";
import type { PlatformRelease } from "@minekube/alchemy/PlatformRelease";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Random, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
// The Paper versions CI publishes a server image of (ghcr.io/minekube/minekube-paper:<version>), bundled into the CLI.
import paperImages from "../runtimes/paper/versions.json" with { type: "json" };
import { step } from "./steps.ts";

/** PaperMC's projects that `mk` runs. */
export type Project = "paper" | "velocity";

/** A build of a PaperMC project: its version and build number, as `paper-26.3-273.jar` names them. */
export interface Pinned {
  readonly project: Project;
  readonly version: string;
  readonly build: string;
}

/** PaperMC's download service. */
const fill = "https://fill.papermc.io/v3/projects";

const names: { readonly [P in Project]: string } = { paper: "Paper", velocity: "Velocity" };

export class PlatformUnavailable extends Schema.TaggedError<PlatformUnavailable, { readonly brand: unique symbol }>()("PlatformUnavailable", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const isUnavailable = Schema.is(PlatformUnavailable);

const Build = Schema.Struct({
  id: Schema.Finite,
  channel: Schema.String,
  downloads: Schema.Struct({
    "server:default": Schema.Struct({
      name: Schema.String,
      url: Schema.String,
      checksums: Schema.Struct({ sha256: Schema.String }),
    }),
  }),
});

const Builds = Schema.Array(Schema.Struct({ id: Schema.Finite, channel: Schema.String }));

const Versions = Schema.Struct({ versions: Schema.Array(Schema.Struct({ version: Schema.Struct({ id: Schema.String }) })) });

const client = Effect.map(HttpClient.HttpClient, (http) =>
  http.pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")), HttpClient.filterStatusOk));

/** The jar a build is kept as. */
export const jarName = (pinned: Pinned) => `${pinned.project}-${pinned.version}-${pinned.build}.jar`;

/** The file next to a cached jar with the SHA-256 PaperMC published for it. */
const hashFile = (jar: string) => `${jar}.sha256`;

/**
 * The builds of `version` whose jars lie in `directories` with the hash they were downloaded with, newest first: what
 * `mk` can run without PaperMC.
 */
const cachedBuilds = Effect.fn("cachedBuilds")(function* (project: Project, version: string, directories: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const prefix = `${project}-${version}-`;
  const builds = yield* Effect.forEach(directories, (directory) =>
    fs.readDirectory(directory).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map((files) =>
        Array.flatMap(files, (file) => {
          const build = String.startsWith(file, prefix) && String.endsWith(file, ".jar") ? String.slice(file, prefix.length, -".jar".length) : "";
          return /^[0-9]+$/.test(build) && files.includes(hashFile(file)) ? [Number(build)] : [];
        })
      ),
    ), { concurrency: 1 });
  return Array.sort(Array.dedupe(Array.flatten(builds)), Order.flip(Order.Number));
});

/**
 * The build a release names: its own build, else the newest stable build of its version (the newest build if it has
 * no stable one). Without PaperMC, the newest build whose jar lies in `cached`.
 */
export const resolve = Effect.fn("resolve")(function* (project: Project, release: PlatformRelease, cached: ReadonlyArray<string>) {
  if (release.build !== undefined) return { project, version: release.version, build: `${release.build}` } satisfies Pinned;
  const http = yield* client;
  const listed = yield* http.get(`${fill}/${project}/versions/${release.version}/builds`).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Builds)),
    Effect.result,
  );
  if (listed._tag === "Success") {
    const builds = Array.sort(listed.success, Order.mapInput(Order.flip(Order.Number), (build: { readonly id: number }) => build.id));
    const chosen = Option.orElse(Array.findFirst(builds, (build) => build.channel === "STABLE"), () => Array.head(builds));
    if (Option.isNone(chosen)) return yield* PlatformUnavailable.make({ reason: `${names[project]} ${release.version} has no builds` });
    return { project, version: release.version, build: `${chosen.value.id}` } satisfies Pinned;
  }
  const offline = yield* cachedBuilds(project, release.version, cached);
  const [newest] = offline;
  if (newest === undefined) {
    return yield* PlatformUnavailable.make({
      reason: `${names[project]} ${release.version}: PaperMC has no such version, or is not reachable (${listed.failure.message}). Name a version from https://papermc.io/downloads/${project}.`,
    });
  }
  yield* Console.error(`PaperMC is not reachable; using ${names[project]} ${release.version} build ${newest}, the newest this machine has`);
  return { project, version: release.version, build: `${newest}` } satisfies Pinned;
});

/**
 * The Paper versions a host runs a managed instance on: those CI publishes a server image of
 * (`apps/runtimes/paper/versions.json`). A host refuses others with `Unsupported`.
 */
export const hostedPaper: ReadonlyArray<string> = Array.map(paperImages, ({ version }) => version);

/**
 * The newest version of `project` with a stable build, as `mk init` writes it into a new project; with `among`, the
 * newest of those, such as the versions a host runs (`hostedPaper`).
 */
export const newestStable = Effect.fn("newestStable")(function* (project: Project, among?: ReadonlyArray<string>) {
  const http = yield* client;
  const { versions } = yield* http.get(`${fill}/${project}/versions`).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Versions)));
  // Newest first; release candidates and snapshots have no stable builds. An id that is no version as a project
  // names one is skipped: it would go into the stack, URLs and paths.
  const listed = Array.map(versions, ({ version }) => version.id);
  const candidates = among === undefined ? Array.take(listed, 10) : Array.filter(listed, (version) => among.includes(version));
  for (const version of Array.filter(candidates, Schema.is(PlatformVersion))) {
    const stable = yield* http.get(`${fill}/${project}/versions/${version}/builds?channel=STABLE`).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Builds)));
    if (stable.length > 0) return version;
  }
  return yield* PlatformUnavailable.make({
    reason: among === undefined
      ? `PaperMC lists no stable ${names[project]} version`
      : `PaperMC lists no stable ${names[project]} version of those a host runs: ${Array.join(among, ", ")}`,
  });
}, (effect, project, _among?: ReadonlyArray<string>) => Effect.mapError(effect, (error) => (isUnavailable(error) ? error : PlatformUnavailable.make({ reason: `Asking PaperMC for the newest ${names[project]} version: ${error.message}` }))));

/** Whether the jar at `file` is the one its `.sha256` names: a jar cut short or changed since is not. */
export const intact = Effect.fn("intact")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const expected = yield* fs.readFileString(hashFile(file)).pipe(Effect.option);
  if (Option.isNone(expected)) return false;
  const bytes = yield* fs.readFile(file).pipe(Effect.option);
  if (Option.isNone(bytes)) return false;
  return (yield* digest.digestHex(Digest.sha256, bytes.value)) === String.trim(expected.value);
});

/**
 * Writes `bytes` to `destination` through a file of its own beside it, so a file at the final name is whole and two
 * writers at once never share a partial file. On a system whose rename does not replace, a destination another writer
 * put there first is the same content (both are checked against one hash), so it counts as written.
 */
const writeWhole = Effect.fn("writeWhole")(function* (destination: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const partial = path.join(path.dirname(destination), `.${path.basename(destination)}.${(yield* Random.nextIntBetween(0, 2 ** 40)).toString(36)}.download`);
  yield* fs.writeFile(partial, bytes);
  yield* fs.rename(partial, destination).pipe(
    Effect.catch((error) =>
      Effect.flatMap(fs.exists(destination), (there) => (there ? fs.remove(partial, { force: true }) : Effect.fail(error)))),
  );
});

/**
 * Downloads a PaperMC project's build into `directory` unless an intact copy is there, checked by its SHA-256, and
 * returns the jar's name. The hash stays next to the jar, so a cached jar is checked again on every use.
 */
export const download = Effect.fn("download")(function* (pinned: Pinned, directory: string) {
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const name = jarName(pinned);
  const destination = path.join(directory, name);
  if (yield* intact(destination)) return name;
  const http = yield* client;
  const build = yield* http.get(`${fill}/${pinned.project}/versions/${pinned.version}/builds/${pinned.build}`).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Build)),
  );
  const file = build.downloads["server:default"];
  const body = yield* http.get(file.url).pipe(
    Effect.flatMap((response) => response.arrayBuffer),
    step({ title: `Download ${pinned.project} ${pinned.version} build ${build.id}`, detail: (bytes) => `${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB` }),
  );
  const bytes = new Uint8Array(body);
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  if (sha256 !== file.checksums.sha256) return yield* PlatformUnavailable.make({ reason: `Checksum mismatch for ${file.name}` });
  yield* keep(destination, bytes);
  return name;
});

/**
 * Keeps a jar that was checked against what its source published at `destination`, with its SHA-256 next to it
 * (`intact` checks it on every later use): the hash first, so a jar at its name always has the hash it is checked
 * against.
 */
export const keep = Effect.fn("keep")(function* (destination: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
  yield* writeWhole(hashFile(destination), new TextEncoder().encode(`${sha256}\n`));
  yield* writeWhole(destination, bytes);
});
