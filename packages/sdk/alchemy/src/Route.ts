/**
 * Where players go for an address of a network: `Minekube.Route("Entry", { network, hostname: "@", to: "role=proxy" })`.
 * A hostname is one DNS label under the network (`arena` is `arena.<network>.<domain>`), `@` is the bare address, the
 * network's entry, which without a route is the servers labeled `minekube.com/entry=true`. `to` is a label selector in
 * its text form, or an instance resource, which makes `minekube.com/instance=<name>` (`PUT /v1/networks/:network/routes/:hostname`).
 *
 * One resource per hostname, so several stacks can each claim their own: the API refuses a hostname another route holds
 * (409), so creating one never takes over, and a resource moves or releases only the revision it wrote. A route someone
 * changed or took over since stays theirs: the next deploy says so rather than writing over it, and deleting the resource
 * leaves it alone. An existing route is adopted only with `--adopt`.
 */
import { instanceLabel } from "@minekube/network/Registry";
import * as LabelSelector from "@minekube/network/LabelSelector";
import { type NetworkRoute } from "@minekube/network/Routes";
import { isResolved } from "alchemy/Diff";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect, Option, Schema } from "effect";
import { MinekubeApi } from "./Api.ts";

/** An instance resource, or anything that names an instance as its outputs do: the route leads to it alone. */
export interface InstanceRef {
  readonly network: string;
  readonly name: string;
}

export interface RouteProps {
  /** The network the route is of. */
  readonly network: string;
  /** One DNS label under the network, or `@` for its bare address, the entry. */
  readonly hostname: string;
  /** The servers players go to: a label selector in its text form (`game=arena,mode in (solo,duo)`), or an instance. */
  readonly to: string | InstanceRef;
}

export interface RouteAttributes {
  readonly network: string;
  readonly hostname: string;
  /** What the route leads to, as the API keeps it: the selector, normalized. */
  readonly selector: string;
  /** The API's revision of the route as this resource wrote it: what it moves or releases. */
  readonly revision: number;
}

export interface Route extends Resource<"Minekube.Route", RouteProps, RouteAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Route = Resource<Route>("Minekube.Route");

/** What the stack declared cannot be a route. */
export class InvalidRoute extends Schema.TaggedError<InvalidRoute, { readonly brand: unique symbol }>()("InvalidRoute", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** A route another stack, `mk route` or someone else made holds the hostname, and this resource never wrote it as it stands. */
export class RouteHeld extends Schema.TaggedError<RouteHeld, { readonly brand: unique symbol }>()("RouteHeld", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

/** The selector `to` names, as the API keeps it. */
const selectorOf = (props: Pick<RouteProps, "network" | "to">) => {
  const { network, to } = props;
  if (typeof to === "string") {
    return Effect.mapError(LabelSelector.parse(to), (error) => InvalidRoute.make({ reason: `"${to}" is no label selector: ${error.message}` }));
  }
  return to.network === network
    ? Effect.succeed<LabelSelector.LabelSelector>({ matchLabels: { [instanceLabel]: to.name } })
    : Effect.fail(InvalidRoute.make({ reason: `The route is of ${network} but its instance ${to.name} is of ${to.network}: a route leads only to the servers of its own network` }));
};

const asRoute = (network: string, route: NetworkRoute): RouteAttributes => ({
  network,
  hostname: route.hostname,
  selector: LabelSelector.format(route.selector),
  revision: route.revision,
});

export const RouteProvider =
  Provider.effect(Route, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const find = (network: string, hostname: string) =>
      Effect.map(api.call((client) => client.routes.list({ params: { network } })), (routes) => Array.findFirst(routes, (route) => route.hostname === hostname));
    return {
      stables: ["network", "hostname"],
      // A hostname of a network is the route: another one is another route. The same one leading to the same servers is
      // no change, whichever way `to` names them (an instance's attributes also change with its generation).
      diff: Effect.fn(function* ({ news, olds }) {
        if (!isResolved(news)) return undefined;
        if (news.network !== olds.network || news.hostname !== olds.hostname) return { action: "replace" as const };
        const next = yield* Effect.option(selectorOf(news));
        const previous = yield* Effect.option(selectorOf(olds));
        return Option.isSome(next) && Option.isSome(previous) && LabelSelector.format(next.value) === LabelSelector.format(previous.value)
          ? { action: "noop" as const }
          : undefined;
      }),
      // A route that exists and this stack has not written is another's: `--adopt` takes it over.
      read: Effect.fn(function* ({ olds, output }) {
        const found = yield* find(olds.network, olds.hostname);
        if (Option.isNone(found)) return undefined;
        const attributes = asRoute(olds.network, found.value);
        return output === undefined ? Unowned(attributes) : attributes;
      }),
      reconcile: Effect.fn(function* ({ news, output, session }) {
        const { network, hostname } = news;
        const selector = yield* selectorOf(news);
        const current = yield* find(network, hostname);
        // Written over only as this resource wrote it: any other revision is a change someone else made.
        const owned = Option.filter(current, (route) => output !== undefined && route.revision === output.revision);
        if (Option.isSome(current) && Option.isNone(owned)) {
          return yield* RouteHeld.make({
            reason: `${hostname} of ${network} leads to ${LabelSelector.format(current.value.selector)} already, and this stack did not write it as it stands (revision ${current.value.revision}). ` +
              `Remove it (mk route remove ${hostname} --network ${network}) or deploy with --adopt to take it over`,
          });
        }
        if (Option.isNone(current) && output !== undefined) yield* session.note(`${hostname} of ${network} was removed: claiming it again`);
        const replace = Option.getOrUndefined(Option.map(owned, (route) => route.revision));
        const route = yield* api.call((client) => client.routes.put({
          params: { network, hostname },
          payload: { selector, ...(replace === undefined ? {} : { replace }) },
        }));
        return asRoute(network, route);
      }),
      // Released only at the revision this resource wrote: a route changed or taken over since is someone else's now.
      delete: Effect.fn(function* ({ output, session }) {
        yield* api.call((client) => client.routes.remove({ params: { network: output.network, hostname: output.hostname }, query: { ifRevision: output.revision } })).pipe(
          Effect.catchIf((error) => error.status === 404, () => Effect.void),
          Effect.catchIf((error) => error.status === 409, () =>
            session.note(`${output.hostname} of ${output.network} was changed since this stack wrote it: it stays`)),
        );
      }),
    };
  }));
