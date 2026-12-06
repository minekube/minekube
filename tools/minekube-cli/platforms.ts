/**
 * Paper and Velocity as PaperMC's download service (Fill) offers them: the versions, the builds of each, and each
 * build's jar with its SHA-256. The dev servers run these jars and `mk types` generates a project's types from them,
 * for the version the project names (docs/projects.md, "Plattform-Versionen").
 */
import type { PlatformRelease } from "@minekube/vite/Config";
import { Array, Console, Effect, FileSystem, Option, Order, Path, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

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

/** The builds of `version` whose jars lie in `directories`, newest first: what `mk` can run without PaperMC. */
const cachedBuilds = Effect.fn("cachedBuilds")(function* (project: Project, version: string, directories: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const prefix = `${project}-${version}-`;
  const builds = yield* Effect.forEach(directories, (directory) =>
    fs.readDirectory(directory).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.map(Array.flatMap((file) => {
        const build = String.startsWith(file, prefix) && String.endsWith(file, ".jar") ? String.slice(file, prefix.length, -".jar".length) : "";
        return /^[0-9]+$/.test(build) ? [Number(build)] : [];
      })),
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

/** The newest version of `project` with a stable build, as `mk init` writes it into a new project. */
export const newestStable = Effect.fn("newestStable")(function* (project: Project) {
  const http = yield* client;
  const { versions } = yield* http.get(`${fill}/${project}/versions`).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Versions)));
  // Newest first; release candidates and snapshots have no stable builds.
  for (const { version } of Array.take(versions, 10)) {
    const stable = yield* http.get(`${fill}/${project}/versions/${version.id}/builds?channel=STABLE`).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Builds)));
    if (stable.length > 0) return version.id;
  }
  return yield* PlatformUnavailable.make({ reason: `PaperMC lists no stable ${names[project]} version` });
}, (effect, project) => Effect.mapError(effect, (error) => (isUnavailable(error) ? error : PlatformUnavailable.make({ reason: `Asking PaperMC for the newest ${names[project]} version: ${error.message}` }))));

/** Downloads a PaperMC project's build into `directory` unless it is there, checked by its SHA-256, and returns the jar's name. */
export const download = Effect.fn("download")(function* (pinned: Pinned, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const name = jarName(pinned);
  const destination = path.join(directory, name);
  if (yield* fs.exists(destination)) return name;
  const http = yield* client;
  const build = yield* http.get(`${fill}/${pinned.project}/versions/${pinned.version}/builds/${pinned.build}`).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Build)),
  );
  const file = build.downloads["server:default"];
  yield* Console.log(`Downloading ${pinned.project} ${pinned.version} build ${build.id}`);
  const body = yield* http.get(file.url).pipe(Effect.flatMap((response) => response.arrayBuffer));
  const bytes = new Uint8Array(body);
  const sha256 = yield* digest.digestHex(Digest.sha256, bytes);
  if (sha256 !== file.checksums.sha256) return yield* PlatformUnavailable.make({ reason: `Checksum mismatch for ${file.name}` });
  yield* fs.makeDirectory(directory, { recursive: true });
  // Written beside its final name, so a jar that exists is whole.
  const partial = path.join(directory, `.${name}.download`);
  yield* fs.writeFile(partial, bytes);
  yield* fs.rename(partial, destination);
  return name;
});
