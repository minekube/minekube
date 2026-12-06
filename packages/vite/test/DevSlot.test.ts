import { describe, expect, it } from "bun:test";
import { Array, ConfigProvider, Effect, Option, Record } from "effect";
import { addressesOf, devAddresses, devSlot, directoriesOf, localApi, apiStage, slots } from "../src/DevSlot.ts";

/** Every port of `addresses`, nested ones included. */
const ports = (addresses: unknown): ReadonlyArray<number> =>
  typeof addresses === "number"
    ? [addresses]
    : typeof addresses === "object" && addresses !== null
      ? Array.flatMap(Record.values({ ...addresses }), ports)
      : [];

/** What `config` reads with `env` as the environment: its value, or its error's message. */
const read = <A>(config: Effect.Effect<A, { readonly message: string }>, env: { readonly [name: string]: string }) =>
  Effect.runSync(config.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.match({ onFailure: (error) => error.message, onSuccess: (value): A | string => value }),
  ));

describe("dev slots", () => {
  it("never give two setups, or two services of one, the same port", () => {
    const all = Array.flatMap(Array.makeBy(slots, (slot) => ports({ ...addressesOf(slot), slot: undefined })), (each) => each);
    expect(new Set(all).size).toBe(all.length);
    expect(Math.max(...all)).toBeLessThan(49152);
  });

  it("are 0 unless MINEKUBE_DEV_SLOT names another, and move every port by 100 each", () => {
    expect(read(devSlot, {})).toBe(0);
    expect(read(localApi, {})).toBe("http://localhost:4776");
    expect(read(localApi, { MINEKUBE_DEV_SLOT: "3" })).toBe("http://localhost:5076");
    expect(read(devAddresses, { MINEKUBE_DEV_SLOT: "1" })).toEqual(addressesOf(1));
    expect(addressesOf(1).network.relay).toBe(25677);
  });

  it("give each slot's API its own state, and an API on a port of no slot none to keep", () => {
    expect(Array.map([4776, 4876, 14676], apiStage)).toEqual([Option.some("dev"), Option.some("dev-1"), Option.some("dev-99")]);
    expect(Array.map([4777, 61776, 4676], apiStage)).toEqual([Option.none(), Option.none(), Option.none()]);
  });

  it("give each slot directories of its own in a shared Minekube home", () => {
    expect(directoriesOf({ root: "/home", slot: 0 })).toEqual({ server: "/home/server", minestom: "/home/minestom", network: "/home/network", proxy: "/home/network/velocity", clients: "/home/clients", relay: "/home/relay", instances: "/home/instances", volumes: "/home/volumes" });
    expect(directoriesOf({ root: "/home", slot: 3 })).toEqual({ server: "/home/server-3", minestom: "/home/minestom-3", network: "/home/network-3", proxy: "/home/network-3/velocity", clients: "/home/clients-3", relay: "/home/relay-3", instances: "/home/instances-3", volumes: "/home/volumes-3" });
  });

  it("refuse what names no slot before any port is used", () => {
    for (const value of ["100", "-1", "1.5", "two"]) {
      expect(read(devSlot, { MINEKUBE_DEV_SLOT: value })).toContain("MINEKUBE_DEV_SLOT");
    }
  });
});
