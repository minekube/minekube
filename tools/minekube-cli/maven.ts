/**
 * The API jars of other plugins a project types with its platform (`plugins` in `paper` or `velocity` of its
 * `vite.config.ts`), from the Maven repository each plugin publishes its API to: Maven Central unless the project names
 * another. Checked by the strongest checksum the repository publishes, and kept in the Minekube home with their
 * SHA-256 as PaperMC's jars are (`keep`, `intact`).
 */
import { mavenOf, type PluginApi } from "@minekube/vite/Config";
import { Array, Console, Effect, Option, Path, Schema, String } from "effect";
import { Digest } from "effect/crypto";
import { HttpClient, HttpClientRequest } from "effect/http";
import { intact, keep } from "./platforms.ts";

export const mavenCentral = "https://repo1.maven.org/maven2";

export class PluginApiUnavailable extends Schema.TaggedError<PluginApiUnavailable, { readonly brand: unique symbol }>()("PluginApiUnavailable", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The checksums a repository may publish next to a jar, strongest first. */
const checksums = [["sha512", Digest.sha512], ["sha256", Digest.sha256], ["sha1", Digest.sha1]] as const;

/** `net.luckperms:api:5.5` as its parts. The configuration checked the coordinate, so it has three. */
const partsOf = (coordinate: string) => {
  const [group, artifact = "", version = ""] = String.split(coordinate, ":");
  return { group, artifact, version };
};

/**
 * The API jar `plugin` names, downloaded into `directory` (`<group>/<artifact>-<version>.jar`) unless an intact copy
 * is there, and its path.
 */
export const pluginJar = Effect.fn("pluginJar")(function* (plugin: PluginApi, directory: string) {
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const coordinate = mavenOf(plugin);
  const { group, artifact, version } = partsOf(coordinate);
  const destination = path.join(directory, group, `${artifact}-${version}.jar`);
  if (yield* intact(destination)) return destination;
  const repository = typeof plugin === "string" ? mavenCentral : plugin.repository;
  const url = `${repository}/${String.replaceAll(group, ".", "/")}/${artifact}/${version}/${artifact}-${version}.jar`;
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "minekube-cli")), HttpClient.filterStatusOk);
  yield* Console.log(`Downloading ${coordinate}`);
  const body = yield* http.get(url).pipe(
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.mapError((error) => PluginApiUnavailable.make({ reason: `${coordinate} is not at ${url} (${error.message})` })),
  );
  const bytes = new Uint8Array(body);
  // The strongest checksum the repository has; a repository that publishes none is not trusted.
  let published: Option.Option<readonly [string, Digest.Algorithm, string]> = Option.none();
  for (const [extension, algorithm] of checksums) {
    const text = yield* http.get(`${url}.${extension}`).pipe(Effect.flatMap((response) => response.text), Effect.option);
    if (Option.isSome(text)) {
      published = Option.some([extension, algorithm, text.value] as const);
      break;
    }
  }
  if (Option.isNone(published)) return yield* PluginApiUnavailable.make({ reason: `${url} has no checksum (.sha512, .sha256 or .sha1) to check it against` });
  const [extension, algorithm, text] = published.value;
  const expected = String.toLowerCase(Array.headNonEmpty(String.split(String.trim(text), " ")));
  const actual = yield* digest.digestHex(algorithm, bytes);
  if (actual !== expected) return yield* PluginApiUnavailable.make({ reason: `${coordinate} from ${url} does not have the ${extension} the repository publishes for it` });
  yield* keep(destination, bytes);
  return destination;
});
