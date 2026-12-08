/**
 * The local stage of Alchemy: every address of the dev setup on this machine, in one place: the dev server, the dev network with its relay,
 * the Minekube API and iroh relay, the devtools and the daemon. `MINEKUBE_DEV_SLOT=N` moves them all by N×100, for a
 * second dev setup next to the first (an agent's, a test's), with directories of its own in the Minekube home. No
 * two slots share a port: the base ports differ in their last two digits, or by more than all slots span.
 *
 * Named dev instances with free ports (docs/projects.md) replace this later.
 */
import { Config, ConfigProvider, Effect, FileSystem, Option, Path, Schema } from "effect";
import { homedir } from "node:os";
import { dual } from "effect/Function";

/**
 * The Minekube home, where `mk` and the stacks keep what is of this machine: the dev servers (`server`, `network`,
 * `clients`, `instances`), Java and the downloads (`cache`, `minecraft`), the sessions of `mk login` and the key the
 * local API trusts. MINEKUBE_HOME if set, else `.dev` in the checkout this package is in, else `~/.minekube`.
 */
export const minekubeHome: Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("MINEKUBE_HOME"));
  if (Option.isSome(configured)) return path.resolve(configured.value);
  // This package is `packages/sdk/alchemy/src` in the checkout, where `mk` is `apps/cli/cli.ts`; installed in a project it is not.
  const root = path.resolve(import.meta.dirname, "../../../..");
  return (yield* fs.exists(path.join(root, "apps/cli/cli.ts"))) ? path.join(root, ".dev") : path.join(homedir(), ".minekube");
}).pipe(Effect.orDie);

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
    /** The dev server's profiler endpoint (the runtime's `Control`), on 127.0.0.1, which only `mk daemon` and its token reach. */
    control: port(4777),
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
 * the dev network (its proxy in `velocity`), the daemon's clients, the state of the local API (`mk api`), the relay of `mk relay` and `mk dev`, and the process host's managed instances
 * (`instances/<network>/<name>`) and their volumes (`volumes/<network>/<volume>`), and the profiles of the dev server
 * (`profiles`, with the token of its profiler endpoint). Past slot 0 each name ends in `-<slot>`, so the setups of two slots
 * can share one home and its downloads, never a server.
 */
export const directoriesOf = ({ root, slot }: { readonly root: string; readonly slot: number }) => {
  const named = (name: string) => `${root}/${slot === 0 ? name : `${name}-${slot}`}`;
  return { server: named("server"), minestom: named("minestom"), network: named("network"), proxy: `${named("network")}/velocity`, clients: named("clients"), api: named("api"), relay: named("relay"), instances: named("instances"), volumes: named("volumes"), profiles: named("profiles") };
};

export type DevDirectories = ReturnType<typeof directoriesOf>;

/** The first slot's addresses, which the docs and the help name. */
export const defaults = addressesOf(0);

/** A dev slot: which dev setup on this machine, 0 to 99. */
export const DevSlotNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: slots - 1 }, {
  message: `a dev slot is a whole number from 0 to ${slots - 1}: which dev setup on this machine this is`,
}));

/** MINEKUBE_DEV_SLOT, 0 by default; anything else than a slot fails before a port is used. */
export const devSlot: Config.Config<number> = Config.schema(DevSlotNumber, "MINEKUBE_DEV_SLOT").pipe(Config.withDefault(0));

/** Whether MINEKUBE_DEV_SLOT is set, which the slot a command is given (`--slot`, `dev.slot`) does not override. */
export const devSlotSet: Config.Config<boolean> = Config.String("MINEKUBE_DEV_SLOT").pipe(Config.option, Config.map(Option.isSome));

/**
 * Runs `effect` in dev slot `slot`: every port and directory it reads (`devAddresses`, `devDirectoriesIn`) is that
 * slot's, as if MINEKUBE_DEV_SLOT said so.
 */
export const inSlot: {
  (slot: number): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  <A, E, R>(effect: Effect.Effect<A, E, R>, slot: number): Effect.Effect<A, E, R>;
} = dual(2, <A, E, R>(effect: Effect.Effect<A, E, R>, slot: number): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const current = yield* ConfigProvider.ConfigProvider;
    const chosen = ConfigProvider.orElse(ConfigProvider.fromUnknown({ MINEKUBE_DEV_SLOT: `${slot}` }), current);
    return yield* Effect.provideService(effect, ConfigProvider.ConfigProvider, chosen);
  }));

/**
 * The dev slot whose API listens on `port`, which keeps its state in that slot's `api` directory, so the APIs of two
 * dev setups never share instances and networks. None for a port of no slot (a test's, `mk api --port`): that API is
 * throwaway, with state of its own that goes with it.
 */
export const apiSlot = (port: number): Option.Option<number> => {
  const slot = (port - defaults.api) / 100;
  return Number.isInteger(slot) && slot >= 0 && slot < slots ? Option.some(slot) : Option.none();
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
