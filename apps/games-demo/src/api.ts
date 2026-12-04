import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity, OpenApi } from "effect/http-api";
import { Action, ActionResult, GameEvent, TargetStatus } from "./generated-contract";
import { Recording } from "./replay";

export const EventResult = Schema.Struct({ actions: Schema.Array(ActionResult) });

export class TargetRejected extends Schema.TaggedError<TargetRejected>()(
  "TargetRejected",
  { message: Schema.String },
  { httpApiStatus: 422 },
) {}

export class TargetUnavailable extends Schema.TaggedError<TargetUnavailable>()(
  "TargetUnavailable",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

export class DemoAuthorization extends HttpApiMiddleware.Service<DemoAuthorization>()("Minekube/GamesDemo/Auth", {
  security: { bearer: HttpApiSecurity.bearer },
  error: HttpApiError.UnauthorizedNoContent,
}) {}

export const GamesApi = HttpApi.make("Minekube Games demo").add(HttpApiGroup.make("game").add(
  HttpApiEndpoint.get("status", "/status", { success: TargetStatus, error: TargetUnavailable }),
  HttpApiEndpoint.get("contract", "/contract", { success: Schema.Json, error: TargetUnavailable }),
  HttpApiEndpoint.get("recording", "/recording", {
    success: Recording,
    error: HttpApiError.NotFoundNoContent,
  }),
  HttpApiEndpoint.post("action", "/actions", {
    payload: Action,
    success: ActionResult,
    error: [TargetRejected, TargetUnavailable],
  }),
  HttpApiEndpoint.post("event", "/events", {
    payload: GameEvent,
    success: EventResult,
    error: [TargetRejected, TargetUnavailable],
  }),
).prefix("/api").middleware(DemoAuthorization)).annotate(OpenApi.Title, "Minekube Games demo");
