/**
 * An image's tag resolved to its digest at its registry (the OCI distribution API, anonymously, with the bearer token
 * the registry asks for), so a pod runs exactly the image the host chose, and only a new start picks up a moved tag.
 */
import { Clock, Effect, Option, Schema, String } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/** Why the host could not resolve an image. */
export class ImageError extends Schema.TaggedError<ImageError, { readonly brand: unique symbol }>()("ImageError", { image: Schema.String, reason: Schema.String }) {
  override get message() {
    return `${this.image}: ${this.reason}`;
  }
}

/** Every kind of manifest a tag may name, a multi-platform index first. */
const manifests = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

const Token = Schema.Struct({ token: Schema.optionalKey(Schema.String), access_token: Schema.optionalKey(Schema.String) });
const decodeToken = Schema.decodeUnknownEffect(Schema.fromJsonString(Token));

/** `registry/repository:tag` in its parts; a reference without a registry is Docker Hub's. */
export const parse = (image: string) => {
  const colon = Option.getOrElse(String.lastIndexOf(":")(image), () => -1);
  const slash = Option.getOrElse(String.indexOf("/")(image), () => -1);
  if (colon <= slash) return Option.none();
  const name = String.slice(image, 0, colon);
  const tag = String.slice(image, colon + 1);
  const first = String.slice(name, 0, Math.max(0, slash));
  const hasRegistry = slash > 0 && (String.includes(".")(first) || String.includes(":")(first) || first === "localhost");
  const registry = hasRegistry ? first : "registry-1.docker.io";
  const path = hasRegistry ? String.slice(name, slash + 1) : String.includes("/")(name) ? name : `library/${name}`;
  return Option.some({ registry, repository: path, tag, name });
};

/** The parameters of a `WWW-Authenticate: Bearer realm="…",service="…",scope="…"` challenge. */
export const challenge = (header: string) => {
  const parameters = new Map<string, string>();
  for (const match of String.matchAll(/(\w+)="([^"]*)"/gu)(header)) {
    const [, key, value] = match;
    if (key !== undefined && value !== undefined) parameters.set(key, value);
  }
  return parameters;
};

/**
 * Resolves image tags to digests, keeping each for `ttl` milliseconds: `ghcr.io/org/image:tag` becomes
 * `ghcr.io/org/image@sha256:…`.
 */
export const resolver = Effect.fn("Images.resolver")(function* (ttl: number) {
  const http = yield* HttpClient.HttpClient;
  const cache = new Map<string, { readonly digest: string; readonly at: number }>();

  const head = (url: string, token: string | undefined) =>
    http.execute(
      HttpClientRequest.head(url).pipe(
        HttpClientRequest.setHeader("accept", manifests),
        token === undefined ? (request) => request : HttpClientRequest.bearerToken(token),
      ),
    );

  return (image: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = cache.get(image);
      if (cached !== undefined && now - cached.at < ttl) return cached.digest;
      const parsed = parse(image);
      if (Option.isNone(parsed)) return yield* ImageError.make({ image, reason: "no tag" });
      const { registry, repository, tag, name } = parsed.value;
      const url = `https://${registry}/v2/${repository}/manifests/${tag}`;
      let response = yield* head(url, undefined);
      if (response.status === 401) {
        const parameters = challenge(response.headers["www-authenticate"] ?? "");
        const realm = parameters.get("realm");
        if (realm === undefined) return yield* ImageError.make({ image, reason: "the registry asks for credentials it does not name" });
        const answer = yield* http.execute(HttpClientRequest.get(realm, {
          urlParams: { service: parameters.get("service") ?? registry, scope: parameters.get("scope") ?? `repository:${repository}:pull` },
        }));
        const text = yield* answer.text;
        const token = yield* decodeToken(text);
        response = yield* head(url, token.token ?? token.access_token);
      }
      if (response.status !== 200) return yield* ImageError.make({ image, reason: `the registry answered ${response.status}` });
      const digest = response.headers["docker-content-digest"];
      if (digest === undefined) return yield* ImageError.make({ image, reason: "the registry answered without a digest" });
      const pinned = `${name}@${digest}`;
      cache.set(image, { digest: pinned, at: now });
      return pinned;
    }).pipe(Effect.mapError((error) => (error._tag === "ImageError" ? error : ImageError.make({ image, reason: error.message }))));
});
