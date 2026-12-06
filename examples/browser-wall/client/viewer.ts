import { Client, MinecraftClient } from "@minekube/client";
import { Array, Effect, Layer, Schedule } from "effect";
import { View } from "effect/ui";
import { grid } from "../src/BrowserWall.ts";
import * as Wall from "./wall.ts";
import { FindWall, ViewerMessage, Watch, WallViewer } from "./WallViewer.ts";

// The viewer's client half: it reads the wall from the client's own world, typed from the client jar.
const tileCount = grid.columns * grid.rows;

/** The wall, once the player is in a world and sees it whole. */
export const wall = (minecraft: net.minecraft.client.Minecraft) =>
  Effect.sync(() => Wall.find(minecraft, tileCount)).pipe(
    Effect.filterOrFail((found) => found !== undefined, () => "no wall in sight yet"),
    Effect.retry(Schedule.spaced("250 millis")), // until the server sent the frames: never fails
    Effect.orDie,
  );

const Commands = Layer.mergeAll(
  FindWall.toLayer(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    return () => Effect.as(wall(minecraft), ViewerMessage.FoundWall());
  })),
  Watch.toLayer(Effect.gen(function* () {
    const { minecraft } = yield* MinecraftClient;
    return ({ tiles }) =>
      Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep("100 millis");
          const seen = yield* wall(minecraft);
          const now = Wall.tiles(minecraft, seen);
          if (Array.join(now, ",") !== Array.join(tiles, ",")) return ViewerMessage.SawTiles({ tiles: now });
        }
      });
  })),
);

const Viewer = Client.component(WallViewer).make({ view: () => View.text("") });

export default Client.make(Client.mount(Viewer, {}).pipe(Effect.provide(Commands)));
