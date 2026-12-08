/**
 * A network's routes: where players go for each address under it. A route maps a hostname, one DNS label under the
 * network (`arena` is `arena.<network>.<domain>`), to a label selector; the entry of the network, where players typing
 * its bare address go, is the route of the bare address, which every surface writes `@` (as a zone file does for its
 * apex: `@` is no DNS label, so it names no hostname). Without a route for it, the entry is the instances labeled
 * `minekube.com/entry=true`.
 *
 * A route is claimed, never overwritten by accident: a `PUT` creates it only where nobody holds the hostname (409
 * `Conflict` otherwise), and replaces a route only on purpose, either one at the `revision` the caller read (what a
 * stack's resource does, so it moves only its own route) or whatever holds it (`replace: "any"`, `mk route set --replace`).
 * A `DELETE` with `ifRevision` removes only that revision's route. Which networks a caller may change is the
 * API's `AdminToken`: an admin, or the account that owns the network.
 */
import { Record, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Forbidden, NotFound } from "./Errors.ts";
import { Conflict } from "./Instances.ts";
import * as LabelSelector from "./LabelSelector.ts";
import { NetworkName } from "./Registry.ts";

/** The hostname of the route of a network's bare address, its entry. */
export const apex = "@";

/** What a route is of: one DNS label under the network, or the bare address (`@`). */
export const Hostname = Schema.String.check(Schema.isPattern(/^(@|[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)$/u)).annotate({ identifier: "RouteHostname" });
export type Hostname = typeof Hostname.Type;

/** The most routes a network holds. */
export const maxRoutes = 128;

/** A selector in its text form (`game=arena,mode in (solo,duo)`) that picks something: an empty one would pick every instance. */
export const RouteSelector = LabelSelector.FromString.check(
  Schema.makeFilter((selector: LabelSelector.LabelSelector) =>
    Record.keys(selector.matchLabels ?? {}).length + (selector.matchExpressions ?? []).length > 0 || "A route needs a selector that picks instances, such as game=arena"),
);

/** A revision: when the route was written, or one past the one before it. It only grows, also past a removal. */
const Revision = Schema.Int.annotate({ identifier: "RouteRevision" });

/** One route of a network. */
export const NetworkRoute = Schema.Struct({
  /** One DNS label, or `@` for the bare address. */
  hostname: Hostname,
  /** The instances players go to. */
  selector: RouteSelector,
  /** Changes with each write of the route: what a caller shows to move or remove it only as it read it. */
  revision: Revision,
}).annotate({ identifier: "NetworkRoute" });
export type NetworkRoute = typeof NetworkRoute.Type;

export const PutRoute = Schema.Struct({
  selector: RouteSelector,
  /**
   * Without it the route is created, and refused (409) where the hostname is held. A revision: replaces the route only
   * while it is at that revision (409 otherwise, also when it is gone). `"any"`: replaces whatever holds the hostname,
   * on purpose.
   */
  replace: Schema.optionalKey(Schema.Union([Schema.Literal("any"), Revision])),
}).annotate({ identifier: "PutRoute" });
export type PutRoute = typeof PutRoute.Type;

const IntFromString = Schema.FiniteFromString.check(Schema.isInt());

const at = { network: NetworkName, hostname: Hostname };

/**
 * For a network's owner or an admin: its routes, as JSON refusals with their tag, as the instance endpoints give them.
 * The bare address is `@` in the path (`/v1/networks/play/routes/@`).
 */
export class RoutesApi extends HttpApiGroup.make("routes")
  /** The network's routes, the bare address first, then by hostname. Empty: the entry is `minekube.com/entry=true`. */
  .add(HttpApiEndpoint.get("list", "/v1/networks/:network/routes", {
    params: { network: NetworkName },
    success: Schema.Array(NetworkRoute),
    error: [NotFound, Forbidden],
  }))
  /** Claims or moves a route, as `PutRoute` says; answers the route as it stands. 409 `Conflict` where it may not. */
  .add(HttpApiEndpoint.put("put", "/v1/networks/:network/routes/:hostname", {
    params: at,
    payload: PutRoute,
    success: NetworkRoute,
    error: [Conflict, NotFound, Forbidden],
  }))
  /** Releases a route, only at `ifRevision` when given (409 `Conflict` for another one); 404 where there is none. */
  .add(HttpApiEndpoint.delete("remove", "/v1/networks/:network/routes/:hostname", {
    params: at,
    query: { ifRevision: Schema.optionalKey(IntFromString) },
    success: HttpApiSchema.NoContent,
    error: [Conflict, NotFound, Forbidden],
  })) {}

