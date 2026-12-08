/**
 * What `mk` and the stacks share to call the Minekube API as someone: the token (`managerToken`), and a refusal said
 * as one line with its status (`refused`). Both are free of the CLI, which a project's stack runs without.
 */
import { BadRequest, Forbidden, NotFound, TooManyRequests, Unauthorized } from "@minekube/network/MinekubeApi";
import { Conflict, NoHost, Occupied, OverQuota, Unsupported } from "@minekube/network/Instances";
import { Config, Effect, Option, Redacted, Schema } from "effect";
import { session } from "./Account.ts";
import * as Operator from "./Operator.ts";

/**
 * The token `mk` manages networks at `api` with: MINEKUBE_API_TOKEN, an admin's, short-lived from the
 * API's issuer (for staging `kubectl create token mk-admin -n minekube-staging --audience <api>`) or of an OIDC rule's
 * (a CI job's); for an API on this machine one `mk` makes, as its admin; else the session of `mk login`, which
 * manages what the account has a role on.
 */
export const managerToken = Effect.fn("managerToken")(function* (api: string) {
  const configured = yield* Config.option(Config.Redacted("MINEKUBE_API_TOKEN"));
  if (Option.isSome(configured)) return configured.value;
  if (["localhost", "127.0.0.1"].includes(new URL(api).hostname)) return yield* Operator.token("admin", api);
  const { access } = yield* session(api);
  return Redacted.make(access);
});

/** What `mk` says when the API refuses its token: where the token came from. */
export const whichToken = "mk uses MINEKUBE_API_TOKEN while it is set, else an admin token of its own for the local API, else the session of mk login";

export class ApiRefused extends Schema.TaggedError<ApiRefused, { readonly brand: unique symbol }>()("ApiRefused", { status: Schema.Int, reason: Schema.String }) {
  override get message() {
    // The API's own reason says what is wrong; the status adds nothing for a person.
    return `${this.reason}${this.status === 401 ? `. ${whichToken}` : ""}`;
  }
}

// The client decoded each refusal by its tag (the older plain-text ones by their status): some share a status, as
// `Forbidden`, `OverQuota` and `NoHost` do, so the status follows from the tag, never the other way round.
const isRefusal = Schema.is(Schema.Union([BadRequest, Unauthorized, Forbidden, NotFound, TooManyRequests, Conflict, Occupied, OverQuota, NoHost, Unsupported]));
const statuses = { BadRequest: 400, Unauthorized: 401, Forbidden: 403, NotFound: 404, TooManyRequests: 429, Conflict: 409, Occupied: 423, OverQuota: 403, NoHost: 403, Unsupported: 422 } as const;

/** Why the API refused, with its status. */
export const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, (error) => (isRefusal(error) ? ApiRefused.make({ status: statuses[error._tag], reason: error.reason }) : error));

