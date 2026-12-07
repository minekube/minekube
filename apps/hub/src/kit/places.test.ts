import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as Host from "../world/Host.ts";
import * as World from "../world/World.ts";
import { Area } from "./Area.ts";
import { Door } from "./Door.ts";
import { Pressable } from "./Pressable.ts";

// The world's headless behaviours on a world host: a door the consumer opens and closes, a plate stepped on, an area
// entered and left in a turned region.

const alex = World.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");
const click = (x: number, y: number, z: number): World.BlockEvent => ({ player: alex, position: { x, y, z }, face: "north", hand: "main" });

const Message = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Pressed: {},
  Entered: { player: World.PlayerId },
  Left: { player: World.PlayerId },
  Closed: {},
});
type Message = typeof Message.Type;

const Model = Schema.Struct({ open: Schema.Boolean, presses: Schema.Int, inside: Schema.Array(World.PlayerId), area: Schema.Boolean, heard: Schema.Int });

const Station = Component.withElements(World.vocabulary)({ name: "Station", model: Model, message: Message }).make({
  init: () => ({ open: false, presses: 0, inside: [], area: true, heard: 0 }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }),
    Pressed: ($) => $.evolve({ presses: $.model.presses + 1 }),
    Entered: ($, { player }) => $.evolve({ inside: [...$.model.inside, player], heard: $.model.heard + 1 }),
    Left: ($, { player }) => $.evolve({ inside: Array.filter($.model.inside, (p) => p !== player), heard: $.model.heard + 1 }),
    Closed: ($) => $.evolve({ area: false }),
  },
  view: (h, model) =>
    h.region(
      Door({
        open: model.open,
        onToggle: (open): Message => Message.Toggled({ open }),
        view: (door) =>
          h.region(
            door.frame(h.box.from(0, 64, 0).to(4, 68, 0).fill("edges").block("minecraft:copper_block")),
            door.open ? [] : door.panel(h.box.from(1, 65, 0).to(3, 67, 0).block("minecraft:glass")),
          ),
      }),
      Pressable({ onPress: (): Message => Message.Pressed(), view: (plate) => plate.plate(h.block.at(10, 63, 10).block("minecraft:polished_tuff")) }),
      model.area && h.region.at(20, 0, 0).turn(1).children(
        Area({
          onEnter: ({ player }): Message => Message.Entered({ player }),
          onLeave: ({ player }): Message => Message.Left({ player }),
          view: (area) => area.zone(h.zone.from(0, 64, 0).to(2, 66, 5)),
        }),
      ),
    ),
});

const run = <A>(steps: (root: Renderer.Root<typeof Model.Type, Message, {}>, world: Host.WorldHost) => Effect.Effect<A>) => {
  const world = Host.make(() => {});
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const root = yield* Renderer.mount(Station, {}, world.container);
    yield* Effect.sleep("5 millis");
    return yield* steps(root, world);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the station, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(world.host)))));
};

const settle = Effect.sleep("5 millis");

describe("kit", () => {
  test("a door's panel and frame toggle the open state the consumer keeps, and open leaves its opening empty", () =>
    run((root, world) =>
      Effect.gen(function* () {
        expect(world.fire(2, 66, 0, "click", click(2, 66, 0))).toBe(true);
        yield* settle;
        expect(root.model()?.open).toBe(true);
        expect(world.blockAt(2, 66, 0)).toBe(world.blockAt(100, 100, 100));
        expect(world.fire(0, 64, 0, "click", click(0, 64, 0))).toBe(true);
        yield* settle;
        expect(root.model()?.open).toBe(false);
      })));

  test("a plate is pressed by stepping on it, not by a click", () =>
    run((root, world) =>
      Effect.gen(function* () {
        expect(world.fire(10, 63, 10, "click", click(10, 63, 10))).toBe(false);
        world.fire(10, 63, 10, "step", click(10, 63, 10));
        yield* settle;
        expect(root.model()?.presses).toBe(1);
      })));

  test("an area in a turned region reports players entering and leaving it", () =>
    run((root, world) =>
      Effect.gen(function* () {
        // Turned once clockwise at x 20: the zone's x 0..2, z 0..5 is the world's x 15..20, z 0..2.
        world.move(alex, { x: 16, y: 65, z: 1 });
        yield* settle;
        expect(root.model()?.inside).toEqual([alex]);
        world.move(alex, { x: 16, y: 65, z: 2 });
        yield* settle;
        expect(root.model()?.inside).toEqual([alex]);
        world.move(alex, { x: 21, y: 65, z: 1 });
        yield* settle;
        expect(root.model()?.inside).toEqual([]);
        world.move(alex, { x: 20, y: 64, z: 0 });
        world.move(alex, undefined);
        yield* settle;
        expect(root.model()?.inside).toEqual([]);
      })));

  test("an area that is gone hears from nobody, whoever was in it", () =>
    run((root, world) =>
      Effect.gen(function* () {
        world.move(alex, { x: 16, y: 65, z: 1 });
        yield* settle;
        expect(root.model()?.heard).toBe(1);
        root.send(Message.Closed());
        yield* settle;
        world.move(alex, { x: 30, y: 65, z: 1 });
        world.move(alex, { x: 16, y: 65, z: 1 });
        world.move(alex, undefined);
        yield* settle;
        expect(root.model()?.heard).toBe(1);
      })));
});
