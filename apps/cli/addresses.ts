/**
 * Every address `mk` prints for a person, from one place: where players join a network or a server on this machine,
 * and the URLs of the HTTP services. Commands talk to the services at their loopback ports; what they print comes
 * from here, so a change of how players or people reach something is one change.
 */
import { addressesOf, apiSlot } from "@minekube/alchemy/DevSlot";
import { Array, Option } from "effect";

/** The port Minecraft clients reach when an address names none. */
const minecraftPort = 25565;

/** The dev slot whose local API `api` is, on this machine. */
export const slotOf = (api: string): Option.Option<number> => {
  const url = URL.parse(api);
  return url === null || !Array.contains(["localhost", "127.0.0.1"], url.hostname) ? Option.none() : apiSlot(Number(url.port));
};

/**
 * Where players of `network` at `api` join: `<network>.<domain>`, and at a dev slot's local API on the port of the
 * slot's relay, which is 25565 only in slot 0.
 */
export const joinAddress = ({ network, domain, api }: { readonly network: string; readonly domain: Option.Option<string>; readonly api: string }) =>
  Option.match(domain, {
    onNone: () => network,
    onSome: (at) => {
      const relay = at === "localhost" ? Option.map(slotOf(api), (slot) => addressesOf(slot).relay) : Option.none();
      return Option.match(Option.filter(relay, (port) => port !== minecraftPort), { onNone: () => `${network}.${at}`, onSome: (port) => `${network}.${at}:${port}` });
    },
  });

/** Where players join a server or a relay that listens on this machine at `port`. */
export const localJoin = (port: number) => (port === minecraftPort ? "localhost" : `localhost:${port}`);

/** The URL of an HTTP service that listens on this machine's loopback at `port`, as commands reach it. */
export const localUrl = (port: number) => `http://127.0.0.1:${port}`;
