/**
 * Who has a role on a network, or on the API, stated in code (`Minekube.Access`): the tuples of `role` for `subjects`, and
 * nothing else of that role's. `PATCH /v1/networks/:network/access` (`PATCH /v1/access` without `network`, for the
 * API's admins) is the one call it makes, with the subjects it gives and the ones it gave before and no longer does,
 * so a deploy changes exactly its own tuples: others another stack, `mk access` or an invite wrote stay.
 *
 * ```ts
 * yield* Minekube.Access("Deployers", { network: "play", role: "deployer", subjects: [(yield* Minekube.player("Alex")), ci.subject] });
 * yield* Minekube.Access("Friends", { network: "play", role: "join", subjects: [Minekube.serversOf("lobby")] });
 * ```
 *
 * A subject is `account:<id>` (`Minekube.player(name)` looks the id up through the API at plan, so a name is read once),
 * `oidc:<rule id>` (`Minekube.Oidc`'s `subject`), `servers:<network>` (`Minekube.serversOf`) or `host:<id>`
 * (`Minekube.host`), which only the role `uses` takes: the host the network runs its instances on. One tuple belongs to one
 * resource: two resources that give the same role to the same subject take it from each other when one goes.
 */
import { type AccessSubject, type NetworkRole, type Role, type ApiRole } from "@minekube/network/Access";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Array, Effect, Schema } from "effect";
import { ApiFailed, MinekubeApi } from "./Api.ts";

export interface AccessProps {
  /** The network the role is on; without it, the API's own roles (`admin`, `login_server`), which only its admins give. */
  readonly network?: string;
  readonly role: Role;
  /** Who has the role: `account:<id>`, `oidc:<rule id>`, `servers:<network>` or `host:<id>`. */
  readonly subjects: ReadonlyArray<AccessSubject>;
}

export interface AccessAttributes {
  readonly network?: string;
  readonly role: Role;
  /** The subjects this resource gave the role to: what it takes back. */
  readonly subjects: ReadonlyArray<AccessSubject>;
}

export interface Access extends Resource<"Minekube.Access", AccessProps, AccessAttributes> {}
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource: a stack calls it with its id and props.
export const Access = Resource<Access>("Minekube.Access");

/** The subject of the servers of `network`: they have the role as members, by the token their instance key signs. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a value built from a name, as a stack writes it: no subject to pipe.
export const serversOf = (network: string): AccessSubject => `servers:${network}`;

/** The account of a Minecraft name, as Minekube knows it, through the API: a player who logged in once. */
export const player = Effect.fn("player")(function* (name: string) {
  const api = yield* MinekubeApi;
  const found = yield* api.call((client) => client.players.player({ params: { name } }));
  return found.id;
}, (effect) => Effect.map(effect, (id): AccessSubject => `account:${id}`));

/** Changes a role's tuples in one call. */
const change = (
  api: MinekubeApi["Service"],
  scope: string | undefined,
  role: Role,
  adds: ReadonlyArray<AccessSubject>,
  removes: ReadonlyArray<AccessSubject>,
) => {
  const grants = (subjects: ReadonlyArray<AccessSubject>) => Array.map(subjects, (subject) => ({ role, subject }));
  if (adds.length === 0 && removes.length === 0) return Effect.void;
  const payload = { ...(adds.length === 0 ? {} : { adds: grants(adds) }), ...(removes.length === 0 ? {} : { removes: grants(removes) }) };
  return Effect.asVoid(
    api.call((client) => (scope === undefined ? client.apiAccess.change({ payload }) : client.access.change({ params: { network: scope }, payload }))),
  );
};

/** A role that cannot be on that scope: a network's roles are not the API's. */
export class InvalidAccess extends Schema.TaggedError<InvalidAccess, { readonly brand: unique symbol }>()("InvalidAccess", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const apiRoles: ReadonlyArray<Role> = ["admin", "login_server"] satisfies ReadonlyArray<ApiRole>;
const networkRoles: ReadonlyArray<Role> = ["owner", "admin", "deployer", "join", "allocator", "uses"] satisfies ReadonlyArray<NetworkRole>;

/** Whether `role` is one `network` has (a network's roles), or the API has (no network). */
const fits = (network: string | undefined, role: Role) => Array.contains(network === undefined ? apiRoles : networkRoles, role);

export const AccessProvider =
  Provider.effect(Access, Effect.gen(function* () {
    const api = yield* MinekubeApi;
    return {
      // The subjects are what changes: the scope and the role of a resource move it, which reconcile does.
      diff: ({ news, olds }) => Effect.sync(() => {
        if (!isResolved(news)) return undefined;
        const same = news.network === olds.network && news.role === olds.role &&
          news.subjects.length === olds.subjects.length && Array.every(news.subjects, (subject) => Array.contains(olds.subjects, subject));
        return same ? { action: "noop" as const } : undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        if (!fits(news.network, news.role)) {
          return yield* InvalidAccess.make({
            reason: news.network === undefined
              ? `${news.role} is no role of the API: ${Array.join(apiRoles, ", ")}`
              : `${news.role} is no role of a network: ${Array.join(networkRoles, ", ")}`,
          });
        }
        const subjects = Array.dedupe(news.subjects);
        // What this resource gave before and gives no more, also where it gave it: another scope or role takes it back there.
        const moved = output !== undefined && (output.network !== news.network || output.role !== news.role);
        if (moved) yield* change(api, output.network, output.role, [], output.subjects);
        const gone = output === undefined || moved ? [] : Array.filter(output.subjects, (subject) => !Array.contains(subjects, subject));
        yield* change(api, news.network, news.role, subjects, gone);
        return { ...(news.network === undefined ? {} : { network: news.network }), role: news.role, subjects };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* change(api, output.network, output.role, [], output.subjects).pipe(
          // The network or the tuples are gone already.
          Effect.catchIf((error: ApiFailed) => error.status === 404, () => Effect.void),
        );
      }),
    };
  }));
