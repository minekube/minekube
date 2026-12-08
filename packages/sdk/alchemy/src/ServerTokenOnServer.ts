/**
 * `ServerToken` as a server runs it: the Worker's URL from the environment the plan gave the bundle, and tokens signed
 * by the server's own instance key, which its connector holds. Nothing here knows the stack: a call names the Worker by
 * its logical id, which its class carries, so no module of the Worker's own is read.
 */
import { Instance } from "@minekube/runtime";
import { taggedFunction } from "alchemy/Util/effect";
import { Config, Context, Effect, Layer } from "effect";
import { type ServerEndpoint, TokenUnavailable, workerUrlKey, type WorkerNamed } from "./Bindings.ts";

/** The binding's contract on a server: a Worker's endpoint, by its logical id. */
class Endpoints extends Context.Service<Endpoints, (worker: WorkerNamed) => Effect.Effect<ServerEndpoint>>()("@minekube/alchemy/ServerTokenOnServer/Endpoints") {}

/** `ServerToken(worker)`, as a bundle's program asks for it, and the key a Layer provides it under. */
export const ServerToken = taggedFunction(Endpoints, (worker: WorkerNamed) => Endpoints.use((endpoint) => endpoint(worker)));

/** A token for `audience` from this server's connector, or why there is none. */
const tokenFor = (audience: string) =>
  Instance.token({ audience }).pipe(Effect.mapError((error) => TokenUnavailable.make({ reason: error.message })));

/** `ServerToken` on a server: the endpoint the plan recorded, with the connector's tokens for it. */
export const ServerTokenInstance = Layer.succeed(ServerToken, (worker: WorkerNamed) =>
  Config.String(workerUrlKey(worker.LogicalId)).pipe(
    // A plan that recorded no URL (a Worker with none) leaves nothing to call: the bundle was built wrong.
    Effect.orDie,
    Effect.map((url): ServerEndpoint => ({ url, token: tokenFor(url) })),
  ));
