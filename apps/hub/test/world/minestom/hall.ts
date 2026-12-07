import { Minestom, MinestomServer } from "@minekube/minestom";
import { Clock, Effect, Schema, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import * as Departures from "../../../src/departures.ts";
import { chunks, Hall, spawn, viewDistance } from "../../../src/Hall.ts";
import * as Board from "../../../src/kit/Board.ts";
import * as WorldSurface from "../../../src/world/minestom.ts";

// The hall on Minestom, to walk through and for screenshots (`screenshots.ts`): players arrive at the spawn in creative,
// to fly, at sunset, and see the whole nave: the instance sends as many chunks as a client asks for, up to 16. A small
// station around the hall keeps its board and time, as the hub does: the board turns to the time each minute.

const GameMode = Java.type("net.minestom.server.entity.GameMode");
const LightingChunk = Java.type("net.minestom.server.instance.LightingChunk");
const Pos = Java.type("net.minestom.server.coordinate.Pos");

type Instance = net.minestom.server.instance.Instance;

const Message = UiSchema.TaggedEnum({ Ticked: { now: Schema.Finite }, Flapped: {} });

const Station = WorldSurface.component({
  name: "Station",
  model: Schema.Struct({ board: Board.State, time: Schema.String }),
  message: Message,
}).make({
  init: () => ({ board: Board.start(Departures.rows({ time: "", arrived: undefined })), time: "" }),
  update: {
    Ticked: ($, { now }) => {
      const time = Departures.clock(now);
      return time === $.model.time ? $ : $.evolve({ time, board: Board.retarget($.model.board, Departures.rows({ time, arrived: undefined })) });
    },
    Flapped: ($) => (Board.turning($.model.board) ? $.evolve({ board: Board.step($.model.board) }) : $),
  },
  subscriptions: ($) => [
    Subscription.make("clock", Stream.tick("1 second").pipe(Stream.mapEffect(() => Clock.currentTimeMillis), Stream.map((now) => Message.Ticked({ now })))),
    Board.flapping($.model.board, Message.Flapped()),
  ],
  view: (h, model) => Hall(h, { props: { board: model.board, time: model.time } }),
});

export default Minestom.make(Effect.gen(function* () {
  const { process } = yield* MinestomServer;
  const instance: Instance = process.instance().createInstanceContainer();
  instance.setChunkSupplier((at: Instance, x: number, z: number) => new LightingChunk(at, x, z));
  instance.enableAutoChunkLoad(false);
  instance.viewDistance(Math.max(16, viewDistance));
  yield* Effect.addFinalizer(() => Effect.sync(() => process.instance().unregisterInstance(instance)));
  // Sunset, held there, as the hub holds its noon.
  instance.setTime(12_300);
  instance.defaultClock()?.pause();
  yield* Minestom.on("net.minestom.server.event.player.AsyncPlayerConfigurationEvent", (event) =>
    Effect.sync(() => {
      event.setSpawningInstance(instance);
      event.getPlayer().setRespawnPoint(new Pos(spawn.x, spawn.y, spawn.z, spawn.yaw, spawn.pitch));
    }));
  yield* Minestom.on("net.minestom.server.event.player.PlayerSpawnEvent", (event) => Effect.sync(() => event.getPlayer().setGameMode(GameMode.CREATIVE)));
  // As the hub does: its chunks loaded first, so the displays on the end wall have somewhere to stand.
  yield* Effect.forEach(chunks, ([x, z]) => Minestom.future(instance.loadChunk(x, z)), { concurrency: "unbounded", discard: true });
  return yield* WorldSurface.mount(instance, Station, {});
}));
