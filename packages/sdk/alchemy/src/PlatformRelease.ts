/**
 * What Minekube knows of the platforms its bundles run on: which there are (`Platform`), the version of one a project
 * is built for (`PlatformRelease`, as the platform names it, with the APIs of the plugins it calls), and how people
 * write them. Free of Vite, so `mk` reads it without loading Vite.
 */
import { PlatformVersion } from "@minekube/network/Registry";
import { Array, Schema } from "effect";
import { dual } from "effect/Function";

/**
 * Which runtime runs a bundle: `paper` (a game on a Paper server), `minestom` (a game on a Minestom server),
 * `velocity` (a proxy bundle on a Velocity proxy) or `client` (a bundle in the Minekube client runtime, which
 * `mk dev` installs into the daemon's clients and a deploy never uploads: networks run server bundles only).
 */
export const Platform = Schema.Literals(["paper", "minestom", "velocity", "client"]);
export type Platform = typeof Platform.Type;

/** The platforms a network's servers run; `client` bundles stay on the developer's machine. */
export const deployable = (platform: Platform): platform is "paper" | "minestom" | "velocity" => platform !== "client";

/**
 * A Maven artifact as `group:artifact:version`, such as `net.luckperms:api:5.5`. Each part starts with a letter or digit,
 * so none of them leaves the folder it names in a repository or in the Minekube home.
 */
export const MavenCoordinate = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9][A-Za-z0-9_.+-]*$/u),
).annotate({ identifier: "MavenCoordinate" });

/**
 * The API of another plugin on the server that the project's bundles call, typed with the platform's: its API jar as
 * the plugin publishes it on Maven, `net.luckperms:api:5.5` from Maven Central, or `{ maven, repository }` from
 * another repository. Every class of that jar is typed; the plugin itself runs on the server.
 */
export const PluginApi = Schema.Union([
  MavenCoordinate,
  Schema.Struct({ maven: MavenCoordinate, repository: Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^https?:\/\/[^\s?#]+[^/\s?#]$/u)) }),
]).annotate({ identifier: "PluginApi" });
export type PluginApi = typeof PluginApi.Type;

/**
 * The version of a platform a project's bundles are built for, as the platform names it: Paper's Minecraft version
 * (`26.3`, `1.21.8`) or Velocity's (`4.3.1`), as PaperMC does, with a build of it if the project pins one; Minestom's
 * release on Maven Central (`2026.12.07a-26.3`), which has no builds. Like Cloudflare's `compatibility_date`: `mk`
 * generates the project's types from that version's API jars, the dev server runs it, the build's manifest records it
 * with each bundle, and a deploy warns about servers that run another. Without a build, the newest stable build of
 * the version.
 */
export const PlatformRelease = Schema.Struct({
  version: PlatformVersion,
  build: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Opt-in: the APIs of other plugins the bundles call, typed with the platform (`mk types`). */
  plugins: Schema.optionalKey(Schema.Array(PluginApi)),
}).annotate({ identifier: "PlatformRelease" });
export type PlatformRelease = typeof PlatformRelease.Type;

/** A plugin API's coordinate, as `mk` prints it and compares it. */
export const mavenOf = (plugin: PluginApi) => (typeof plugin === "string" ? plugin : plugin.maven);

/** The platforms a project names a version for: those a network's servers run. */
export const versioned = ["paper", "minestom", "velocity"] as const;
export type Versioned = typeof versioned[number];

/** `26.3` or `26.3 build 273`, as `mk` prints a release. */
export const describeRelease = ({ version, build, plugins }: PlatformRelease) =>
  `${build === undefined ? version : `${version} build ${build}`}${plugins === undefined || plugins.length === 0 ? "" : ` with ${Array.join(Array.map(plugins, mavenOf), ", ")}`}`;

/** The platforms' names as people write them. */
export const platformNames: { readonly [P in Platform]: string } = { paper: "Paper", minestom: "Minestom", velocity: "Velocity", client: "the client" };

/** A version of each platform, as the messages that ask for one show it. */
export const exampleVersions: { readonly [P in Versioned]: string } = { paper: "26.3", minestom: "2026.12.07a-26.3", velocity: "4.3.1" };

/** The release of `platform` among `releases`, for a bundle of that platform; a client bundle has none. */
export const releaseOf: {
  (platform: Platform): (releases: { readonly [P in Versioned]?: PlatformRelease }) => PlatformRelease | undefined;
  (releases: { readonly [P in Versioned]?: PlatformRelease }, platform: Platform): PlatformRelease | undefined;
} = dual(2, (releases: { readonly [P in Versioned]?: PlatformRelease }, platform: Platform): PlatformRelease | undefined => (platform === "client" ? undefined : releases[platform]));
