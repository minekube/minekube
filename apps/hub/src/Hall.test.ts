import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Renderer } from "effect/ui";
import { ground, Hall, type Message, Model, spawn } from "./Hall.ts";
import * as Block from "./world/Block.ts";
import * as Host from "./world/Host.ts";
import * as World from "./world/World.ts";

// The hall on a world host: what stands where HALL.md says, the station doors opening to a click, a train boarded.

const alex = World.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

const run = <A>(steps: (root: Renderer.Root<typeof Model.Type, Message, {}>, world: Host.WorldHost) => Effect.Effect<A>) => {
  const world = Host.make(() => {});
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const root = yield* Renderer.mount(Hall, {}, world.container);
    yield* Effect.sleep("20 millis");
    return yield* steps(root, world);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the hall, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(world.host)))));
};

const at = (world: Host.WorldHost, x: number, y: number, z: number) => Block.stateOf(world.blockAt(x, y, z)).id;

describe("Hall", () => {
  test("players arrive on the middle platform under the glass vault, between the tracks", () =>
    run((_root, world) =>
      Effect.sync(() => {
        expect(at(world, Math.floor(spawn.x), ground, Math.floor(spawn.z))).not.toBe("minecraft:air");
        expect(at(world, Math.floor(spawn.x), ground + 1, Math.floor(spawn.z))).toBe("minecraft:air");
        expect(at(world, 8, ground, 0)).toBe("minecraft:rail");
        expect(at(world, -8, ground, 0)).toBe("minecraft:rail");
        expect(at(world, 4, ground, 0)).toBe("minecraft:yellow_concrete");
        expect(at(world, 0, ground + 35, -40)).toBe("minecraft:glass");
      })));

  test("the station doors open to a click", () =>
    run((root, world) =>
      Effect.gen(function* () {
        const pane = { x: 1, y: ground + 2, z: 16 };
        expect(at(world, pane.x, pane.y, pane.z)).toBe("minecraft:glass");
        const event: World.BlockEvent = { player: alex, position: pane, face: "north", hand: "main" };
        expect(world.fire(pane.x, pane.y, pane.z, "click", event)).toBe(true);
        yield* Effect.sleep("20 millis");
        expect(root.model()?.door).toBe(true);
        expect(at(world, pane.x, pane.y, pane.z)).toBe("minecraft:air");
      })));

  test("walking into a tunnel boards its train", () =>
    run((root, world) =>
      Effect.gen(function* () {
        world.move(alex, { x: 8, y: ground + 1, z: -107 });
        yield* Effect.sleep("20 millis");
        expect(root.model()?.departures).toBe(1);
      })));
});
