/**
 * A Minekube network: a name, a boundary and an issuer (`<api>/n/<name>`), owned by the account the stack runs as.
 * Players join it at `<name>.<domain>`. Made with `POST /v1/networks` for an account; an admin's networks are there as
 * it names them.
 */
import { issuerOf } from "@minekube/network/Registry";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { isResource, Resource } from "alchemy/Resource";
import { Array, Effect } from "effect";
import { type ApiFailed, MinekubeApi } from "./Api.ts";

export interface NetworkProps {
  /** The network's name, a DNS label: global at its API, so it is named, never made up. */
  readonly name: string;
}

export interface NetworkAttributes {
  readonly name: string;
  /** The Minekube API it lives at. */
  readonly api: string;
  /** The network as an OpenID issuer: its members' instance tokens, for a backend to verify. */
  readonly issuer: string;
}

export interface Network extends Resource<"Minekube.Network", NetworkProps, NetworkAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Network = Resource<Network>("Minekube.Network");

/** A network as a stack names it: its resource, or its name. */
export type NetworkRef = Network | Input<string>;

/** The name of a network named by `network`: a resource's name, or the name itself. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- picks a name out of a resource or a name: no subject to pipe.
export const networkName = (network: NetworkRef): Input<string> => (isResource(network) ? network.name : network);

/** An admin's token: the account endpoints refuse it, as it belongs to no account. */
const isAdmin = (error: ApiFailed) => error.status === 401;

export const NetworkProvider =
  Provider.effect(Network, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    const attributes = (name: string): NetworkAttributes => ({ name, api: api.url, issuer: issuerOf(new URL(api.url).origin, name) });
    /** Whether the network `name` exists for the stack's caller: an account that owns it, or an admin, for whom any network that is taken (owned, or marked by an invite of an admin's) does. */
    const has = (name: string) =>
      api.call((client) => client.account.networks()).pipe(
        Effect.map((owned) => Array.contains(owned, name)),
        Effect.catchIf(isAdmin, () =>
          api.call((client) => client.access.list({ params: { network: name } })).pipe(
            Effect.as(true),
            Effect.catchIf((error) => error.status === 404, () => Effect.succeed(false)),
          )),
      );
    return {
      stables: ["name", "api", "issuer"],
      // Another name is another network.
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        if (news.name !== olds.name) return { action: "replace" as const };
        return undefined;
      }),
      read: Effect.fn(function* ({ olds }) {
        return (yield* has(olds.name)) ? attributes(olds.name) : undefined;
      }),
      reconcile: Effect.fn(function* ({ news, session }) {
        if (!(yield* has(news.name))) {
          yield* session.note(`Creating network ${news.name}`);
          yield* api.call((client) => client.account.create({ payload: { network: news.name } }));
        }
        return attributes(news.name);
      }),
      // The API deletes no network yet: it stays, with its members, rules and versions, until it can.
      delete: Effect.fn(function* ({ output, session }) {
        yield* session.note(`${output.name} stays: the Minekube API has no way to delete a network yet`);
      }),
    };
  }));
