/**
 * A network's routes (`docs/projects.md`, "Der Eingang"): the pure rules of the `Network` object, which stores each as
 * `route:<hostname>` and a request for one as `Network.putRoute` and `removeRoute` decide it here. The wire is in
 * `@minekube/network/Routes`.
 */
import * as LabelSelector from "@minekube/network/LabelSelector";
import { entryLabel, instanceLabel } from "@minekube/network/Registry";
import { apex, maxRoutes, type PutRoute } from "@minekube/network/Routes";
import { Array, Order, String } from "effect";
import { dual } from "effect/Function";

/** What a `Network` stores per route: where it leads and which write of it this is. */
export interface Stored {
  readonly selector: LabelSelector.LabelSelector;
  readonly revision: number;
}

/** The storage key of the route of `hostname`. */
export const key = (hostname: string) => `route:${hostname}`;
/** What the keys of all routes start with. */
export const prefix = "route:";
/** The last revision given, so a revision never repeats after a route was removed. */
export const lastKey = "routeRevision";

/** Where players typing a network's bare address go without a route for it: the instances labeled `minekube.com/entry=true`. */
const entry: LabelSelector.LabelSelector = { matchLabels: { [entryLabel]: "true" } };

/**
 * Who players typing `<label>.<network>.<domain>` go to: the route of the hostname `label` when there is one, else the
 * managed instance of that name; with no label, the route of the bare address, else the entry.
 */
export const selectorFor: {
  (label: string | undefined): (stored: Stored | undefined) => LabelSelector.LabelSelector;
  (stored: Stored | undefined, label: string | undefined): LabelSelector.LabelSelector;
} = dual(2, (stored: Stored | undefined, label: string | undefined): LabelSelector.LabelSelector =>
  stored !== undefined ? stored.selector : label === undefined ? entry : { matchLabels: { [instanceLabel]: label } });

/** The hostname a stored key is of. */
export const hostnameOf = (storedKey: string) => String.slice(storedKey, prefix.length);

/** Whether two selectors pick the same: as the API keeps them, by their normalized text. */
export const same: {
  (b: LabelSelector.LabelSelector): (a: LabelSelector.LabelSelector) => boolean;
  (a: LabelSelector.LabelSelector, b: LabelSelector.LabelSelector): boolean;
} = dual(2, (a: LabelSelector.LabelSelector, b: LabelSelector.LabelSelector) => LabelSelector.format(a) === LabelSelector.format(b));

/** What a request for a route comes to, given the route that holds the hostname now and how many routes the network has. */
export type Decision =
  /** Write it. */
  | { readonly _tag: "Write" }
  /** It stands as asked already: nothing is written, and its revision stays. */
  | { readonly _tag: "Stands"; readonly route: Stored }
  /** Held, and not asked to be replaced. */
  | { readonly _tag: "Taken"; readonly route: Stored }
  /** Asked to replace the route at a revision it is not at (`route`), or no longer there. */
  | { readonly _tag: "Changed"; readonly route: Stored | undefined }
  | { readonly _tag: "Full" };

/** `current` is the route that holds the hostname, `count` the routes the network has. */
export const decide: {
  (count: number, request: PutRoute): (current: Stored | undefined) => Decision;
  (current: Stored | undefined, count: number, request: PutRoute): Decision;
} = dual(3, (current: Stored | undefined, count: number, request: PutRoute): Decision => {
  const { replace } = request;
  if (current === undefined) {
    if (typeof replace === "number") return { _tag: "Changed", route: undefined };
    return count >= maxRoutes ? { _tag: "Full" } : { _tag: "Write" };
  }
  if (replace === undefined) return { _tag: "Taken", route: current };
  if (replace !== "any" && replace !== current.revision) return { _tag: "Changed", route: current };
  return same(current.selector, request.selector) ? { _tag: "Stands", route: current } : { _tag: "Write" };
});

/** The revision of the next write: one past the last, and not before the time it is written at (`now`, in milliseconds). */
export const nextRevision: {
  (now: number): (last: number | undefined) => number;
  (last: number | undefined, now: number): number;
} = dual(2, (last: number | undefined, now: number) => Math.max((last ?? 0) + 1, now));

/** What removing the route of a hostname at `ifRevision` comes to. */
export type Removal =
  | { readonly _tag: "Remove" }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Changed"; readonly route: Stored };

export const decideRemoval: {
  (ifRevision: number | undefined): (current: Stored | undefined) => Removal;
  (current: Stored | undefined, ifRevision: number | undefined): Removal;
} = dual(2, (current: Stored | undefined, ifRevision: number | undefined): Removal =>
  current === undefined ? { _tag: "Missing" } : ifRevision !== undefined && ifRevision !== current.revision ? { _tag: "Changed", route: current } : { _tag: "Remove" });

/** The bare address first, then the hostnames in the order of their text. */
const byHostname = Order.combine(
  Order.mapInput(Order.Boolean, (route: { readonly hostname: string }) => route.hostname !== apex),
  Order.mapInput(Order.String, (route: { readonly hostname: string }) => route.hostname),
);

/** The routes as listed: the bare address first, then by hostname. */
export const listed = (entries: Iterable<readonly [string, Stored]>) =>
  Array.sort(
    Array.map(Array.fromIterable(entries), ([storedKey, stored]) => ({ hostname: hostnameOf(storedKey), selector: stored.selector, revision: stored.revision })),
    byHostname,
  );
