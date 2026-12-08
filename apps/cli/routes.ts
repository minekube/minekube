/**
 * A network's routes as the Minekube API keeps them (`@minekube/network/Routes`): which instances players go to for
 * each address under the network. `@` is the bare address, the network's entry; without a route for it, the entry is
 * the servers labeled `minekube.com/entry=true`. A stack declares routes too (`Minekube.Route`); these commands are the
 * one-off changes and the view, and call the API and nothing else.
 */
import * as LabelSelector from "@minekube/network/LabelSelector";
import { apex, Hostname, NetworkRoute } from "@minekube/network/Routes";
import { Array, Console, Effect, Schema, String } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { apiFlag, asOwner, managerClient, networkFlag } from "./minekube-api.ts";
import { refused } from "@minekube/alchemy/Manager";
import { jsonFlag, printJson } from "./output.ts";

class InvalidRoute extends Schema.TaggedError<InvalidRoute, { readonly brand: unique symbol }>()("InvalidRoute", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const hostnameArgument = Argument.String("hostname").pipe(
  Argument.withDescription(`One DNS label under the network (arena is arena.<network>.<domain>), or ${apex} for the bare address, the network's entry.`),
);

/** The hostname as the API takes it, read here so a typo fails before the API is asked. */
const hostnameOf = (hostname: string) =>
  Schema.decodeEffect(Hostname)(hostname).pipe(
    Effect.mapError(() => InvalidRoute.make({ reason: `${hostname} is no hostname: one DNS label such as arena (lowercase letters, digits and -), or ${apex} for the bare address` })),
  );

/** Where players typing `hostname` of `network` go to, as a person reads it. */
const addressOf = (network: string, hostname: string) => (hostname === apex ? `the bare address of ${network}` : `${hostname}.${network}`);

const setRoute = Command.make("set", {
  hostname: hostnameArgument,
  selector: Argument.String("selector").pipe(
    Argument.withDescription("The instances players go to, as kubectl -l takes it: game=arena,mode in (solo,duo). Managed instances count too, asleep ones wake."),
  ),
  network: networkFlag,
  replace: Flag.Boolean("replace").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Take the hostname over when another route holds it. Without it mk refuses, so nothing is replaced by accident."),
  ),
  json: jsonFlag,
  api: apiFlag,
}, ({ hostname, selector, network, replace, json, api }) =>
  Effect.gen(function* () {
    const name = yield* hostnameOf(hostname);
    const parsed = yield* Effect.mapError(LabelSelector.parse(selector), (error) => InvalidRoute.make({ reason: `"${selector}" is no label selector: ${error.message}` }));
    const client = yield* managerClient(api);
    const route = yield* refused(client.routes.put({ params: { network, hostname: name }, payload: { selector: parsed, ...(replace ? { replace: "any" as const } : {}) } }));
    if (json) return yield* printJson(NetworkRoute)(route);
    yield* Console.log(`${addressOf(network, route.hostname)} leads to ${LabelSelector.format(route.selector)} now`);
  })
).pipe(
  Command.withShortDescription("Send players who type an address to some servers"),
  Command.withDescription(
    "Make a hostname of a network lead to the servers a label selector picks. The bare address (@) is the network's entry: " +
      "without a route for it, players land on servers labeled minekube.com/entry=true. " +
      "A hostname another route holds is refused unless --replace says so. A one-off change: a stack's Minekube.Route owns its own route and keeps it.\n\n" +
      asOwner,
  ),
  Command.withExamples([
    { command: "mk route set @ role=proxy --network play", description: "Players typing play.<domain> land on the proxies" },
    { command: "mk route set arena \"game=arena,mode in (solo,duo)\" --network play", description: "arena.play.<domain> leads to those servers" },
    { command: "mk route set arena game=duels --network play --replace", description: "Move a hostname another route holds" },
  ]),
);

const removeRoute = Command.make("remove", { hostname: hostnameArgument, network: networkFlag, api: apiFlag }, ({ hostname, network, api }) =>
  Effect.gen(function* () {
    const name = yield* hostnameOf(hostname);
    const client = yield* managerClient(api);
    yield* refused(client.routes.remove({ params: { network, hostname: name }, query: {} }));
    yield* Console.log(
      name === apex
        ? `${network} has no route for its bare address now: players land on servers labeled minekube.com/entry=true`
        : `${addressOf(network, name)} leads nowhere now`,
    );
  })
).pipe(
  Command.withAlias("rm"),
  Command.withShortDescription("Remove a route"),
  Command.withDescription(`Remove the route of a hostname. For the bare address that gives the default entry back.\n\n${asOwner}`),
);

const listRoutes = Command.make("list", { network: networkFlag, json: jsonFlag, api: apiFlag }, ({ network, json, api }) =>
  Effect.gen(function* () {
    const client = yield* managerClient(api);
    const routes = yield* refused(client.routes.list({ params: { network } }));
    if (json) return yield* printJson(Schema.Array(NetworkRoute))(routes);
    if (routes.length === 0) return yield* Console.log(`${network} has no routes: players typing its address land on servers labeled minekube.com/entry=true`);
    const width = Array.reduce(routes, 0, (most, route) => Math.max(most, route.hostname.length));
    for (const route of routes) yield* Console.log(`${String.padEnd(route.hostname, width)}  ${LabelSelector.format(route.selector)}  (revision ${route.revision})`);
    if (!Array.some(routes, (route) => route.hostname === apex)) yield* Console.log(`${apex} (default)  minekube.com/entry=true`);
  })
).pipe(
  Command.withAlias("ls"),
  Command.withShortDescription("List a network's routes"),
  Command.withDescription(`List a network's routes: each hostname and the servers it leads to. ${apex} is the bare address.\n\n${asOwner}`),
);

export const routeCommand = Command.make("route").pipe(
  Command.withShortDescription("Choose where players go for each address of a network"),
  Command.withDescription(
    "The routes of a network: which servers players land on for each hostname under it, and for its bare address, the entry. " +
      "A hostname is one DNS label: arena is arena.<network>.<domain>.",
  ),
  Command.withSubcommands([setRoute, removeRoute, listRoutes]),
);
