import { Minestom, MinestomServer } from "@minekube/minestom";
import { Effect, Schedule } from "effect";
import { Hall, spawn } from "../../../src/Hall.ts";
import * as WorldSurface from "../../../src/world/minestom.ts";

// The hall on Minestom, to walk through and for screenshots (`screenshots.ts`): players arrive at the spawn in creative,
// to fly, at sunset, and see the whole nave: the instance sends as many chunks as a client asks for, up to 16.

const GameMode = Java.type("net.minestom.server.entity.GameMode");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const Pos = Java.type("net.minestom.server.coordinate.Pos");

type Instance = net.minestom.server.instance.Instance;

export default Minestom.make(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instance: Instance = process.instance().createInstanceContainer();
  instance.setChunkSupplier((at: Instance, x: number, z: number) => new LightingChunk(at, x, z));
  instance.enableAutoChunkLoad(false);
  instance.viewDistance(16);
  yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
  // Sunset, held there.
  yield* Effect.forkScoped(Effect.sync(() => instance.setTime(12_300)).pipe(Effect.repeat(Schedule.spaced("1 second"))));
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(instance);
      event.getPlayer().setRespawnPoint(new Pos(spawn.x, spawn.y, spawn.z, spawn.yaw, spawn.pitch));
    }));
  yield* Minestom.on("net.minestom.server.event.player.PlayerSpawnEvent", (event) => Effect.sync(() => event.getPlayer().setGameMode(GameMode.CREATIVE)));
  return yield* WorldSurface.mount(instance, Hall, {});
}));
