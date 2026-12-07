import { Minestom, MinestomServer } from "@minekube/minestom";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import * as WorldSurface from "../../../src/world/minestom.ts";
import * as World from "../../../src/world/World.ts";

// The game of world.e2e.ts: a world view on Minestom. A stone floor, a gold block to click, and a lamp wall above it
// that turns from white to lime with each click. Players arrive on the floor facing the gold block.

const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const Pos = Java.type("net.minestom.server.coordinate.Pos");

type Instance = net.minestom.server.instance.Instance;

const Message = UiSchema.TaggedEnum({ Clicked: { player: World.PlayerId, x: Schema.Int, y: Schema.Int, z: Schema.Int } });

const Game = WorldSurface.component({ name: "WorldE2E", model: Schema.Struct({ lit: Schema.Boolean }), message: Message }).make({
  init: () => ({ lit: false }),
  update: { Clicked: ($) => $.evolve({ lit: !$.model.lit }) },
  view: (h, model) =>
    h.region(
      h.box.from(-8, 64, -8).to(8, 64, 8).block("minecraft:stone"),
      h.block.at(0, 65, -3).block("minecraft:gold_block")
        .on("click", ({ player, position: { x, y, z } }) => Message.Clicked({ player, x, y, z })),
      h.box.from(-2, 66, -6).to(2, 68, -6).block(model.lit ? "minecraft:lime_concrete" : "minecraft:white_concrete"),
    ),
});

export default Minestom.make(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instance: Instance = process.instance().createInstanceContainer();
  instance.setChunkSupplier((at: Instance, x: number, z: number) => new LightingChunk(at, x, z));
  instance.enableAutoChunkLoad(false);
  yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(instance);
      event.getPlayer().setRespawnPoint(new Pos(0.5, 65, 0.5, 180, 0));
    }));
  return yield* WorldSurface.mount(instance, Game, {});
}));
