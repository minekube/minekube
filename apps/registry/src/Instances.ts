import * as LabelSelector from "@minekube/network/LabelSelector";
import type { Instance, Load, RelayInfo } from "@minekube/network/Registry";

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
}

/** Labels the registry sets; an instance's own labels under this prefix are dropped. */
export const systemPrefix = "minekube.com/";
/** Set by an instance itself: players may join it directly (a proxy, or a server without one). */
export const entryLabel = "minekube.com/entry";
/** An instance whose control channel is silent this long is offline. */
export const offlineAfter = 30_000;

const own = (labels: LabelSelector.Labels) =>
  Object.fromEntries(Object.entries(labels).filter(([key]) => key === entryLabel || !key.startsWith(systemPrefix)));

/**
 * How an instance looks to relays and other instances: its own labels plus `minekube.com/platform`,
 * `/version` and `/region` (its home relay's), and `online` while its channel is open and spoke recently.
 */
export const view = (
  stored: Stored,
  connected: boolean,
  now: number,
  relays: ReadonlyArray<RelayInfo>,
  /** Labels the registry gave the instance when it joined (a trust rule's, an invite's), over its own. */
  granted: LabelSelector.Labels = {},
): Instance => {
  const region = relays.find((relay) => sameRelay(relay.url, stored.relay))?.region;
  return {
    id: stored.id,
    labels: {
      ...own(stored.labels),
      ...own(granted),
      ...known("platform", stored.platform),
      ...known("version", stored.version),
      ...known("region", region),
    },
    online: connected && now - stored.seenAt < offlineAfter,
    load: stored.load,
    ...(stored.relay === undefined ? {} : { relay: stored.relay }),
    addrs: stored.addrs,
  };
};

/** A system label, unless its value is unknown. */
const known = (name: string, value: string | undefined) => (value === undefined || value === "" ? {} : { [`${systemPrefix}${name}`]: value });

// iroh writes relay URLs with a trailing slash; the relay may announce itself without.
const sameRelay = (a: string, b: string | undefined) => b !== undefined && a.replace(/\/$/, "") === b.replace(/\/$/, "");

/** Online instances that `selector` picks. */
export const select = (instances: ReadonlyArray<Instance>, selector: LabelSelector.LabelSelector): Array<Instance> =>
  instances.filter((instance) => instance.online && LabelSelector.matches(selector)(instance.labels));

/** Where players who type the network's address go: online instances labeled `minekube.com/entry=true`. */
export const entries = (instances: ReadonlyArray<Instance>): Array<Instance> => select(instances, { matchLabels: { [entryLabel]: "true" } });

/**
 * The network a typed host names: `<network>.<domain>`, or `fallback` (a relay's `--default-network`) for
 * hosts under no network, such as `localhost` or an IP in development.
 */
export const networkOf = (host: string, domain: string, fallback: string | undefined): string | undefined => {
  const suffix = `.${domain}`;
  if (host.endsWith(suffix)) {
    const name = host.slice(0, -suffix.length);
    if (/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(name)) return name;
  }
  return fallback;
};

/**
 * What the Directory's alarm does with the codes of the instances waiting now: the expired ones are due
 * for a new code, and it wakes again for the earliest one left. Whichever instance set the alarm may have
 * left meanwhile; the others still need it.
 */
export const codesDue = <P extends { readonly expiresAt: number }>(pending: ReadonlyArray<P>, now: number) => {
  const due = pending.filter((code) => code.expiresAt <= now);
  const left = pending.filter((code) => code.expiresAt > now).map((code) => code.expiresAt);
  return { due, next: left.length === 0 ? undefined : Math.min(...left) };
};

/** Claim codes: 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L), about 40 bits. */
export const newCode = (): string => {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
};
