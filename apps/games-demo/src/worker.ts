import { Effect, Exit, Layer, Option, Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import { DemoAuthorization, GamesApi, TargetRejected, TargetUnavailable } from "./api";
import { demoGames, type DemoGameId } from "./demo-games";
import { planEvent } from "./game";
import { Action, ActionResult, TargetStatus } from "./generated-contract";
import { Recorder } from "./replay";
import { isWorldCommand, runWorldCommand, slowWorldActions } from "./world-command";

const PaperError = Schema.Struct({ error: Schema.String });

function makeHandler(token: string, adapterUrl: string, selected: DemoGameId, record: boolean) {
  const script = demoGames[selected];
  const authorization = Layer.succeed(DemoAuthorization, DemoAuthorization.of({
    bearer: (handler, { credential }) => Redacted.value(credential) === token
      ? handler
      : Effect.fail(new HttpApiError.Unauthorized()),
  }));
  const handlers = HttpApiBuilder.group(GamesApi, "game", Effect.fn(function* (handlers) {
    const client = yield* HttpClient.HttpClient;
    const recorder = Option.getOrUndefined(yield* Effect.serviceOption(Recorder));
    const send = Effect.fn(function* <A>(request: HttpClientRequest.HttpClientRequest, schema: Schema.Codec<A, unknown>, slow = false) {
      const response = yield* client.execute(request.pipe(
        HttpClientRequest.prependUrl(adapterUrl),
        HttpClientRequest.bearerToken(token),
      )).pipe(
        Effect.timeout(slow ? "50 seconds" : "5 seconds"),
        Effect.mapError(() => new TargetUnavailable({ message: "Paper adapter unavailable" })),
      );
      if (response.status === 422) {
        const detail = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PaperError)),
          Effect.orElseSucceed(() => ({ error: "Paper rejected the action" })),
        );
        return yield* new TargetRejected({ message: detail.error });
      }
      if (response.status !== 200) {
        return yield* new TargetUnavailable({ message: `Paper adapter returned HTTP ${response.status}` });
      }
      return yield* response.json.pipe(
        Effect.timeout("5 seconds"),
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError(() => new TargetUnavailable({ message: "Invalid response from Paper adapter" })),
      );
    });

    const read = <A>(path: string, schema: Schema.Codec<A, unknown>) => send(HttpClientRequest.get(path), schema).pipe(
      Effect.catchTag("TargetRejected", (error) => Effect.fail(new TargetUnavailable({ message: error.message }))),
    );
    const perform = (action: Action) => send(
      HttpClientRequest.post("/actions").pipe(HttpClientRequest.bodyJsonUnsafe(action)),
      ActionResult,
      slowWorldActions.has(action._tag),
    );

    return handlers
      .handle("status", () => read("/status", TargetStatus))
      .handle("contract", () => read("/openapi.json", Schema.Json))
      .handle("recording", () => recorder?.snapshot ?? Effect.fail(new HttpApiError.NotFound()))
      .handle("action", ({ payload }) => perform(payload))
      .handle("event", ({ payload }) => Effect.gen(function* () {
        if (payload._tag === "command.invoked" && isWorldCommand(payload)) {
          return yield* runWorldCommand(payload, perform, read("/status", TargetStatus).pipe(
            Effect.map(({ capabilities }) => capabilities.actions),
          ));
        }
        const trace = yield* (recorder?.begin(payload) ?? Effect.succeed(undefined));
        return yield* Effect.gen(function* () {
          const plan = yield* planEvent(script, payload).pipe(
            Effect.mapError(() => new TargetRejected({ message: "Game handler produced an invalid action" })),
          );
          if (trace) yield* trace.recordPlan(plan);
          const results = yield* Effect.forEach(plan.actions, (action) => perform(action).pipe(
            Effect.tap((result) => trace?.acknowledge(result) ?? Effect.void),
          ));
          return { actions: results };
        }).pipe(Effect.onExit((exit) => trace?.finish(Exit.isSuccess(exit) ? "completed" : "failed") ?? Effect.void));
      }));
  }));
  return HttpRouter.toWebHandler(HttpApiBuilder.layer(GamesApi, { openapiPath: "/openapi.json" }).pipe(
    Layer.provide(handlers),
    Layer.provide([
      authorization,
      FetchHttpClient.layer,
      HttpServer.layerServices,
      record ? Recorder.layer(selected).pipe(Layer.provide(SecureRandom.layerWebCrypto)) : Layer.empty,
    ]),
  ), { disableLogger: true }).handler;
}

let handle: ReturnType<typeof makeHandler> | undefined;

export default {
  fetch(request: Request, env: {
    MINEKUBE_GAMES_TOKEN?: string;
    MINEKUBE_GAMES_ADAPTER_URL: string;
    MINEKUBE_GAMES_DEMO: DemoGameId;
    MINEKUBE_GAMES_RECORD?: string;
  }) {
    const token = env.MINEKUBE_GAMES_TOKEN;
    if (!token) return new Response("Demo token not configured", { status: 503 });
    const selected = Object.hasOwn(demoGames, env.MINEKUBE_GAMES_DEMO) ? env.MINEKUBE_GAMES_DEMO : "sign";
    return (handle ??= makeHandler(
      token, env.MINEKUBE_GAMES_ADAPTER_URL, selected, env.MINEKUBE_GAMES_RECORD === "true",
    ))(request);
  },
};
