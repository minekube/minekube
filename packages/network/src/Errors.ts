/**
 * How the Minekube API refuses: a status and the reason in plain text, which the connector and relay print as they
 * get it; or, where statuses repeat (the instance endpoints: 403 is `Forbidden` and `OverQuota`), the refusal as JSON
 * with its tag, `{ "_tag": "OverQuota", "reason": "…" }`, which a client decodes by the tag. Its own module, so the API's groups in other modules (`Instances.ts`) and `MinekubeApi.ts`, which puts them
 * together, share these without importing each other.
 */
import { ErrorReporter, Schema, SchemaTransformation } from "effect";
import { HttpApiSchema } from "effect/http-api";

/** Sent as the reason alone, in plain text. */
export const asText = <Self extends { readonly reason: string }>(error: Schema.Codec<Self, unknown> & { readonly make: (props: { readonly reason: string }) => Self }) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.toType(error),
      SchemaTransformation.transform({ decode: (reason) => error.make({ reason }), encode: (refusal: Self) => refusal.reason }),
    ),
    HttpApiSchema.asText(),
  );

export class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>()("BadRequest", { reason: Schema.String }, { httpApiStatus: 400 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()("Unauthorized", { reason: Schema.String }, { httpApiStatus: 401 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()("Forbidden", { reason: Schema.String }, { httpApiStatus: 403 }) {
  readonly [ErrorReporter.ignore] = true;
}
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()("NotFound", { reason: Schema.String }, { httpApiStatus: 404 }) {
  readonly [ErrorReporter.ignore] = true;
}

/**
 * Too many requests by one caller in a short time: try again after `Retry-After` seconds. The instance endpoints
 * answer it per member, network owner or instance key, so one busy bundle cannot slow its network's others.
 */
export class TooManyRequests extends Schema.TaggedError<TooManyRequests, { readonly brand: unique symbol }>()("TooManyRequests", { reason: Schema.String }, { httpApiStatus: 429 }) {
  readonly [ErrorReporter.ignore] = true;
}

/** What the API answers with other than success. */
export type Refusal = BadRequest | Unauthorized | Forbidden | NotFound;

export const BadRequestText = asText(BadRequest);
export const UnauthorizedText = asText(Unauthorized);
export const ForbiddenText = asText(Forbidden);
export const NotFoundText = asText(NotFound);
export const TooManyRequestsText = asText(TooManyRequests);
