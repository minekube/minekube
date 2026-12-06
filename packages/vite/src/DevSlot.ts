/**
 * Every address of the dev setup on this machine, in one place: the dev server, the dev network with its relay,
 * the Minekube API and iroh relay, the devtools and the daemon. `MINEKUBE_DEV_SLOT=N` moves them all by N×100, for a
 * second dev setup next to the first (an agent's, a test's), with directories of its own in the Minekube home. No
 * two slots share a port: the base ports differ in their last two digits, or by more than all slots span.
 *
 * Named dev instances with free ports (docs/projects.md) replace this later.
 */
import { Config, Option, Schema } from "effect";

/** How many dev setups fit next to one another: slots 0 to 99, the highest port 35491. */
export const slots = 100;

/** The ports of the dev setup in slot `slot`. */
export const addressesOf = (slot: number) => {
  const port = (base: number) => base + slot * 100;
  return {
    slot,
    /** `mk server`: Paper, and its RCON; or Minestom, which has no RCON, on the same port. */
    server: { port: port(25569), rconPort: port(25575) },
    /** The Effect UI devtools, and their MCP server at `/mcp`. */
    devtools: port(4774),
    /** `mk daemon`, the clients. */
    daemon: port(4775),
    /** `mk api`, the Minekube API every command uses unless told another. */
    api: port(4776),
    /** `mk relay`, where its players join. */
    relay: port(25565),
    /** The iroh relay server inside the local relay, which connectors reach it through. */
    irohRelay: port(3340),
    /** `mk server --network`: the relay players join, Velocity behind it, and the two Paper servers with their RCON. */
    network: {
      relay: port(25577),
      velocity: port(25578),
      lobby: { port: port(25580), rconPort: port(25590) },
      arena: { port: port(25581), rconPort: port(25591) },
    },
  } as const;
};

export type DevAddresses = ReturnType<typeof addressesOf>;

/**
 * The directories of the dev setup in slot `slot` in the Minekube home `root`: the dev server, the Minestom dev server,
 * the dev network (its proxy in `velocity`), the daemon's clients, the relay of `mk relay` and `mk dev`, and the process host's managed instances
 * (`instances/<network>/<name>`) and their volumes (`volumes/<network>/<volume>`). Past slot 0 each name ends in `-<slot>`, so the setups of two slots
 * can share one home and its downloads, never a server.
 */
export const directoriesOf = ({ root, slot }: { readonly root: string; readonly slot: number }) => {
  const named = (name: string) => `${root}/${slot === 0 ? name : `${name}-${slot}`}`;
  return { server: named("server"), minestom: named("minestom"), network: named("network"), proxy: `${named("network")}/velocity`, clients: named("clients"), relay: named("relay"), instances: named("instances"), volumes: named("volumes") };
};

export type DevDirectories = ReturnType<typeof directoriesOf>;

/** The first slot's addresses, which the docs and the help name. */
export const defaults = addressesOf(0);

const Slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: slots - 1 }, {
  message: `MINEKUBE_DEV_SLOT is a whole number from 0 to ${slots - 1}: which dev setup on this machine this is`,
}));

/** MINEKUBE_DEV_SLOT, 0 by default; anything else than a slot fails before a port is used. */
export const devSlot: Config.Config<number> = Config.schema(Slot, "MINEKUBE_DEV_SLOT").pipe(Config.withDefault(0));

/**
 * The Alchemy stage the API on `port` keeps its state under in `apps/api/.alchemy`: `dev` for the first dev
 * slot's, `dev-<slot>` for another slot's, so the APIs of two dev setups never share instances and networks. None
 * for a port of no slot (a test's, `mk api --port`): that API is throwaway, with state of its own that goes with it.
 */
export const apiStage = (port: number): Option.Option<string> => {
  const slot = (port - defaults.api) / 100;
  return slot === 0 ? Option.some("dev") : Number.isInteger(slot) && slot > 0 && slot < slots ? Option.some(`dev-${slot}`) : Option.none();
};

/** The addresses of the dev setup MINEKUBE_DEV_SLOT names. */
export const devAddresses: Config.Config<DevAddresses> = Config.map(devSlot, addressesOf);

/** The directories of the dev setup MINEKUBE_DEV_SLOT names, in the Minekube home `root`. */
export const devDirectoriesIn = (root: string): Config.Config<DevDirectories> => Config.map(devSlot, (slot) => directoriesOf({ root, slot }));

/** The network of the dev network on this machine (`mk server --network`), in the local API. */
export const devNetworkName = "dev";

/** The local Minekube API of this slot's dev setup (`mk api`). */
export const localApi: Config.Config<string> = Config.map(devAddresses, ({ api }) => `http://localhost:${api}`);

/** The local daemon of this slot's dev setup (`mk daemon`). */
export const localDaemon: Config.Config<string> = Config.map(devAddresses, ({ daemon }) => `http://127.0.0.1:${daemon}`);
