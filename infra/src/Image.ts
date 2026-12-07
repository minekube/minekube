import { Array, Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** What a registry answers for an anonymous pull token. */
const PullToken = Schema.Struct({ token: Schema.String });

/** Every kind of manifest a tag may name, a multi-platform index first. */
const manifests = Array.join([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
], ", ");

class NoDigest extends Schema.TaggedError<NoDigest, { readonly brand: unique symbol }>()("NoDigest", { image: Schema.String }) {
  override get message() {
    return `${this.image} answered without a digest`;
  }
}

/**
 * The image `ghcr.io/<repository>:<tag>` points at now, by digest (`ghcr.io/<repository>@sha256:…`), read anonymously
 * from the public registry. Deploying the digest rather than the tag makes a new image replace the pods, and only a
 * new one.
 */
export const pinned = Effect.fn("Image.pinned")(function* (repository: string, tag: string) {
  const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const { token } = yield* http
    .get(`https://ghcr.io/token?scope=repository:${repository}:pull`)
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(PullToken)));
  const response = yield* http.execute(
    HttpClientRequest.head(`https://ghcr.io/v2/${repository}/manifests/${tag}`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setHeader("accept", manifests),
    ),
  );
  const digest = response.headers["docker-content-digest"];
  if (digest === undefined) return yield* NoDigest.make({ image: `ghcr.io/${repository}:${tag}` });
  return `ghcr.io/${repository}@${digest}`;
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- a deploy-time lookup on its own: its entry point, with the HTTP client it asks the image registry on.
}, Effect.provide(FetchHttpClient.layer));

/** Alpine, by digest: the shell and `ip` of the small helpers that look at a node's network. */
export const alpine = "alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc";
