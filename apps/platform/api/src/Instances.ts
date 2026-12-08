import * as LabelSelector from "@minekube/network/LabelSelector";
import type { Instance, Load, RelayInfo } from "@minekube/network/Registry";
import { Array, Option, Record, String } from "effect";
import { dual } from "effect/Function";

/** What the `Network` object stores per instance, from its last `Hello` and `Report`. */
export interface Stored {
  readonly id: string;
  readonly labels: LabelSelector.Labels;
  readonly platform: string;
  readonly version: string;
  readonly load: Load;
  readonly relay?: string;
  readonly addrs: ReadonlyArray<string>;
  /** Unix ms of the last message. */
  readonly seenAt: number;
  /** The digests of the bundles it runs, from its last `Report` that said. */
  readonly bundles?: ReadonlyArray<string>;
}

/** Labels the registry sets; an instance's own labels under this prefix are dropped. */
export const systemPrefix = "minekube.com/";
/** Set by an instance itself: players may join it directly (a proxy, or a server without one). */
export const entryLabel = "minekube.com/entry";
/** An instance whose control channel is silent this long is offline. */
export const offlineAfter = 30_000;

const own = (labels: LabelSelector.Labels) =>
  Record.fromEntries(Array.filter(Record.toEntries(labels), ([key]) => key === entryLabel || !String.startsWith(key, systemPrefix)));

/**
 * How an instance looks to relays and other instances: its own labels plus `minekube.com/platform`,
 * `/version`, `/region` (its home relay's) and, for a managed instance's member, `/instance`, and `online` while
 * its channel is open and spoke recently.
 */
export const view: {
  (connected: boolean, now: number, relays: ReadonlyArray<RelayInfo>, granted?: LabelSelector.Labels, instance?: string): (stored: Stored) => Instance;
  (stored: Stored, connected: boolean, now: number, relays: ReadonlyArray<RelayInfo>, granted?: LabelSelector.Labels, instance?: string): Instance;
} = dual((args) => typeof args[1] === "boolean", (
  stored: Stored,
  connected: boolean,
  now: number,
  relays: ReadonlyArray<RelayInfo>,
  /** Labels the registry gave the instance when it joined (an OIDC rule's, an invite's), over its own. */
  granted: LabelSelector.Labels = {},
  /** The managed instance it is the member of, by its name (`minekube.com/instance`): the registry's word, never a label it was given. */
  instance?: string,
): Instance => {
  const region = Option.getOrUndefined(Option.map(Array.findFirst(relays, (relay) => sameRelay(relay.url, stored.relay)), (relay) => relay.region));
  return {
    id: stored.id,
    labels: {
      ...own(stored.labels),
      ...own(granted),
      ...known("platform", stored.platform),
      ...known("version", stored.version),
      ...known("region", region),
      ...known("instance", instance),
    },
    online: connected && now - stored.seenAt < offlineAfter,
    load: stored.load,
    ...(stored.relay === undefined ? {} : { relay: stored.relay }),
    addrs: stored.addrs,
  };
});

/** A system label, unless its value is unknown. */
const known = (name: string, value: string | undefined) => (value === undefined || value === "" ? {} : { [`${systemPrefix}${name}`]: value });

// iroh writes relay URLs with a trailing slash; the relay may announce itself without.
const sameRelay = (a: string, b: string | undefined) => b !== undefined && String.replace(a, /\/$/, "") === String.replace(b, /\/$/, "");

/** Online instances that `selector` picks. */
export const select: {
  (selector: LabelSelector.LabelSelector): (instances: ReadonlyArray<Instance>) => Instance[];
  (instances: ReadonlyArray<Instance>, selector: LabelSelector.LabelSelector): Instance[];
} = dual(2, (instances: ReadonlyArray<Instance>, selector: LabelSelector.LabelSelector): Instance[] =>
  Array.filter(instances, (instance) => instance.online && LabelSelector.matches(selector)(instance.labels)));

/** Where players who type the network's address go: online instances labeled `minekube.com/entry=true`. */
export const entries = (instances: ReadonlyArray<Instance>): Instance[] => select(instances, { matchLabels: { [entryLabel]: "true" } });

const isLabel = (text: string) => /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(text);

/** Where a typed host leads: a network, and a managed instance of it for the instance's own hostname. */
export interface Target {
  readonly network: string;
  readonly instance?: string;
}

/**
 * Where a typed host leads: `<network>.<domain>` to the network's entry, `<instance>.<network>.<domain>` to that
 * managed instance of the network, and any other host to `fallback` (a relay's `--default-network`), such as
 * `localhost` or an IP in development.
 */
export const routeOf: {
  (domain: string, fallback: string | undefined): (host: string) => Target | undefined;
  (host: string, domain: string, fallback: string | undefined): Target | undefined;
} = dual(3, (host: string, domain: string, fallback: string | undefined): Target | undefined => {
  const suffix = `.${domain}`;
  if (String.endsWith(host, suffix)) {
    const labels = String.split(String.slice(host, 0, -suffix.length), ".");
    const [first, second, ...rest] = labels;
    if (first !== undefined && second === undefined && isLabel(first)) return { network: first };
    if (first !== undefined && second !== undefined && rest.length === 0 && isLabel(first) && isLabel(second)) return { network: second, instance: first };
  }
  return fallback === undefined ? undefined : { network: fallback };
});

/**
 * What the Directory's alarm does with the codes of the instances waiting now: the expired ones are due
 * for a new code, and it wakes again for the earliest one left. Whichever instance set the alarm may have
 * left meanwhile; the others still need it.
 */
export const codesDue: {
  (now: number): <P extends { readonly expiresAt: number }>(pending: ReadonlyArray<P>) => { readonly due: P[]; readonly next: number | undefined };
  <P extends { readonly expiresAt: number }>(pending: ReadonlyArray<P>, now: number): { readonly due: P[]; readonly next: number | undefined };
} = dual(2, <P extends { readonly expiresAt: number }>(pending: ReadonlyArray<P>, now: number) => {
  const due = Array.filter(pending, (code) => code.expiresAt <= now);
  const left = Array.map(Array.filter(pending, (code) => code.expiresAt > now), (code) => code.expiresAt);
  return { due, next: left.length === 0 ? undefined : Math.min(...left) };
});

/** Claim codes: 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L), about 40 bits. */
export const newCode = (): string => {
  const alphabet = Array.fromIterable("ABCDEFGHJKMNPQRSTUVWXYZ23456789");
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.join(Array.map(Array.fromIterable(bytes), (byte) => Array.getUnsafe(alphabet, byte % alphabet.length)), "");
};
