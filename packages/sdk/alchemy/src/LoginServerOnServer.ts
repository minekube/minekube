/**
 * `LoginServer` as a server runs it: the Minekube API at the URL the plan recorded, signed in as the server itself. Each
 * request carries a token of the server's instance key for `loginAudience` (its connector signs it; the bundle holds no
 * secret, and nothing is read from a file). Without a token the API refuses and the caller hears that.
 */
import { MinekubeApi } from "@minekube/network/MinekubeApi";
import { Instance } from "@minekube/runtime";
import { Config, Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { LoginServer, loginAudience, loginKeys } from "./Bindings.ts";

/** `LoginServer` on a server: the API's client, made on first use (it builds every endpoint's client), and how a player logs in. */
export const LoginServerToken = Layer.effect(LoginServer, Effect.gen(function* () {
  const baseUrl = yield* Config.String(loginKeys.api);
  const command = yield* Config.String(loginKeys.command);
  const http = yield* HttpClient.HttpClient;
  const api = HttpApiClient.make(MinekubeApi, {
    baseUrl,
    transformClient: HttpClient.mapRequestEffect((request) =>
      Instance.token({ audience: loginAudience }).pipe(
        Effect.map((token) => HttpClientRequest.bearerToken(request, token)),
        // Without a token the API refuses, and the player hears that there is nothing.
        Effect.orElseSucceed(() => request),
      )),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  return LoginServer.of({ api, command: (code) => `${command} ${code}` });
}).pipe(Effect.orDie)).pipe(Layer.provide(FetchHttpClient.layer));
