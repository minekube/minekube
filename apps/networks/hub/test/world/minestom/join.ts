import { fromJava, Minestom, MinestomServer } from "@minekube/minestom";
import { Array, Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import * as Material from "../../../src/world/Material.ts";
import * as WorldSurface from "../../../src/world/minestom.ts";
import * as World from "../../../src/world/World.ts";

// The game of world.e2e.ts's join: a world whose first render is large, started as a player starts to log in, so the
// player is let in and spawns while it renders. Its blocks are sent in slices (`slice`), and the player's join is set
// up between them. `Spawned` says whether blocks of the render were still to come when the player spawned.

const Pos = Java.type("net.minestom.server.coordinate.Pos");

type Instance = net.minestom.server.instance.Instance;

/** A floor of mixed stone, `size` blocks across and `depth` deep, under where players arrive. */
const size = 320;
const depth = 48;
const top = 64;
const chunks = Array.flatMap(Array.range(-1, size / 16), (x) => Array.map(Array.range(-1, size / 16), (z) => [x, z] as const));

const Message = UiSchema.TaggedEnum({
  Started: {},
  Spawned: { player: World.PlayerId, ok: Schema.Boolean, saw: Schema.String },
});

export default Minestom.make(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instance: Instance = process.instance().createInstanceContainer();
  instance.setChunkSupplier(WorldSurface.lightingChunks);
  instance.enableAutoChunkLoad(false);
  yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
  yield* WorldSurface.loadChunks(instance, chunks);
  let placed = 0;
  const total = size * size * depth;
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(instance);
      event.getPlayer().setRespawnPoint(new Pos(size / 2, top + 1, size / 2));
    }));
  const Game = WorldSurface.component({ name: "WorldJoin", model: Schema.Struct({ started: Schema.Boolean }), message: Message }).make({
    init: () => ({ started: false }),
    update: { Started: ($) => $.evolve({ started: true }), Spawned: ($) => $ },
    subscriptions: () => [
      Minestom.event("net.minestom.server.event.player.AsyncPlayerPreLoginEvent", () => Message.Started()),
      Minestom.event("net.minestom.server.event.player.PlayerSpawnEvent", (event) =>
        Message.Spawned({ player: fromJava("java.util.UUID", event.getPlayer().getUuid()), ok: placed < total, saw: `${placed} of ${total} blocks placed` })),
    ],
    view: (h, model) =>
      model.started
        ? h.box.from(0, top - depth + 1, 0).to(size - 1, top, size - 1).block(Material.mix([["minecraft:stone", 3], ["minecraft:andesite", 2], ["minecraft:tuff", 1]]))
        : h.region(),
  });
  return yield* WorldSurface.mount(instance, Game, {}, { load: false, slice: 40, onPatch: (report) => void (placed += report.blocks) });
}));
