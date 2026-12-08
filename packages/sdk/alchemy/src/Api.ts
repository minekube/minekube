/**
 * The Minekube API the resources of a stack call: the one at `url`, as `mk` calls it, with the token `mk` would show
 * (MINEKUBE_API_TOKEN, else an admin token of this machine's for an API on it, else the session of `mk login`). Every
 * resource is calls of this API and nothing else, so a stack works against Minekube's, a self-hosted one or the one
 * `mk api` runs on this machine alike.
 */
import { BunServices } from "@effect/platform-bun";
import { managerToken, refused } from "@minekube/alchemy/Manager";
import { MinekubeApi as Contract } from "@minekube/network/MinekubeApi";
import { Config, Context, Effect, Layer, Option, type Redacted, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { defaultApi } from "./ReleasedApi.ts";

/** Why a call of the Minekube API failed: its status when the API refused it, and why, in the API's words. */
export class ApiFailed extends Schema.TaggedError<ApiFailed, { readonly brand: unique symbol }>()("MinekubeApiFailed", {
  status: Schema.optionalKey(Schema.Int),
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/** The Minekube API's typed client. */
export type Client = Effect.Success<ReturnType<typeof clientAt>>;

/** Where a stack's calls get their token, when its providers were given one in place of `mk`'s (`managerToken`). */
export type TokenSource = Effect.Effect<Redacted.Redacted<string>>;

/** A client of the Minekube API at `url`, made for one call: its token lives minutes. */
const clientAt = (url: string, token?: TokenSource) =>
  Effect.flatMap(token ?? managerToken(url), (token) =>
    HttpApiClient.make(Contract, { baseUrl: url, transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)) }));

const isRefused = (error: unknown): error is { readonly _tag: "ApiRefused"; readonly status: number; readonly reason: string } =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "ApiRefused" && "status" in error && typeof error.status === "number";

const failed = (error: unknown) =>
  isRefused(error)
    ? ApiFailed.make({ status: error.status, reason: error.reason })
    : ApiFailed.make({ reason: error instanceof Error ? error.message : String(error) });

export interface Service {
  /** The API's URL, which the resources record. */
  readonly url: string;
  /** Calls the API with a fresh client; a refusal keeps its status. */
  readonly call: <A, E>(f: (client: Client) => Effect.Effect<A, E>) => Effect.Effect<A, ApiFailed>;
}

export class MinekubeApi extends Context.Service<MinekubeApi, Service>()("@minekube/alchemy/Api/MinekubeApi") {}

/** What a call runs on: Bun's file system and Web Crypto for the token, fetch for the requests. */
const services = Layer.mergeAll(
  BunServices.layer,
  FetchHttpClient.layer,
  Digest.layerWebCrypto,
  Signature.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
);

/**
 * The API at `api`: by default MINEKUBE_API, else the one this package was released for, else the one `mk api` runs on
 * this machine (in the dev slot MINEKUBE_DEV_SLOT names). Local works like remote: the same resources, another URL.
 */
export const layer = (options: { readonly api?: string; readonly token?: TokenSource } = {}) =>
  Layer.effect(MinekubeApi, Effect.gen(function* () {
    const configured = yield* Config.option(Config.String("MINEKUBE_API")).pipe(Effect.orDie);
    const at = options.api ?? Option.getOrUndefined(configured) ?? (yield* Effect.orDie(defaultApi));
    const context = yield* Effect.context<Layer.Success<typeof services>>();
    return {
      url: at,
      call: <A, E>(f: (client: Client) => Effect.Effect<A, E>) =>
        refused(Effect.flatMap(clientAt(at, options.token), f)).pipe(Effect.mapError(failed), Effect.provideContext(context)),
    };
  })).pipe(Layer.provide(services));
