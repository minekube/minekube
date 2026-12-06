/**
 * Every address of the dev setup on this machine, in one place: the dev server, the dev network with its relay,
 * registry and iroh relay, the devtools and the daemon. `MINEKUBE_DEV_SLOT=N` moves them all by N×100, for a
 * second dev setup next to the first (an agent's, a test's), with its own `MINEKUBE_HOME`. No two slots share a
 * port: the base ports differ in their last two digits, or by more than all slots span.
 *
 * Named dev instances with free ports (docs/projects.md) replace this later.
 */
import { Config, Schema } from "effect";

/** How many dev setups fit next to one another: slots 0 to 99, the highest port 35491. */
export const slots = 100;

/** The ports of the dev setup in slot `slot`. */
export const addressesOf = (slot: number) => {
  const port = (base: number) => base + slot * 100;
  return {
    slot,
    /** `mk server`: Paper, and its RCON. */
    server: { port: port(25569), rconPort: port(25575) },
    /** The Effect UI devtools, and their MCP server at `/mcp`. */
    devtools: port(4774),
    /** `mk daemon`, the clients. */
    daemon: port(4775),
    /** `mk registry`, the registry every command uses unless told another. */
    registry: port(4776),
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

/** The first slot's addresses, which the docs and the help name. */
export const defaults = addressesOf(0);

const Slot = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: slots - 1 }, {
  message: `MINEKUBE_DEV_SLOT is a whole number from 0 to ${slots - 1}: which dev setup on this machine this is`,
}));

/** MINEKUBE_DEV_SLOT, 0 by default; anything else than a slot fails before a port is used. */
export const devSlot: Config.Config<number> = Config.schema(Slot, "MINEKUBE_DEV_SLOT").pipe(Config.withDefault(0));

/**
 * The local state of the registry on `port` (its Alchemy stage in `apps/registry/.alchemy`): `dev` for the first dev
 * slot's, `dev-<slot>` for another slot's, so the registries of two dev setups never share instances and networks.
 * A registry on a port of no slot (a test's, `mk registry --port`) is throwaway: they all share `scratch`, so they
 * leave no state behind per port.
 */
export const registryStage = (port: number) => {
  const slot = (port - defaults.registry) / 100;
  return slot === 0 ? "dev" : Number.isInteger(slot) && slot > 0 && slot < slots ? `dev-${slot}` : "scratch";
};

/** The addresses of the dev setup MINEKUBE_DEV_SLOT names. */
export const devAddresses: Config.Config<DevAddresses> = Config.map(devSlot, addressesOf);

/** The local registry of this slot's dev setup (`mk registry`). */
export const localRegistry: Config.Config<string> = Config.map(devAddresses, ({ registry }) => `http://localhost:${registry}`);

/** The local daemon of this slot's dev setup (`mk daemon`). */
export const localDaemon: Config.Config<string> = Config.map(devAddresses, ({ daemon }) => `http://127.0.0.1:${daemon}`);
