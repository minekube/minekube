import { describe, expect, test } from "bun:test";
import { Array, Effect, Schema } from "effect";
import { Component, Renderer, UiSchema } from "effect/ui";
import * as SceneHost from "../scene/Host.ts";
import * as Minecraft from "../scene/Minecraft.ts";
import * as Block from "./Block.ts";
import * as Host from "./Host.ts";
import * as Place from "./Place.ts";
import * as World from "./World.ts";

// One view of blocks and displays on a composite of the world host and the scene host: each host sees its own elements,
// in its own order and under its own nearest ancestor, displays in the place's world; a change reaches only the host
// whose element changed; elements moved or removed leave each host's tree as the view's.

const alex = World.PlayerId.make("36532b5e-c442-3dbb-a24c-c7e55d0f979a");

const Message = UiSchema.TaggedEnum({
  Tick: {},
  Hide: {},
  Swap: {},
  Clicked: {},
  Pressed: {},
});
type Message = typeof Message.Type;

const Model = Schema.Struct({ time: Schema.Int, shown: Schema.Boolean, swapped: Schema.Boolean, clicks: Schema.Int, presses: Schema.Int });

const Station = Component.withElements(Place.vocabulary<{ readonly World: string }>())({ name: "Station", model: Model, message: Message }).make({
  init: () => ({ time: 0, shown: true, swapped: false, clicks: 0, presses: 0 }),
  update: {
    Tick: ($) => $.evolve({ time: $.model.time + 1 }),
    Hide: ($) => $.evolve({ shown: false }),
    Swap: ($) => $.evolve({ swapped: !$.model.swapped }),
    Clicked: ($) => $.evolve({ clicks: $.model.clicks + 1 }),
    Pressed: ($) => $.evolve({ presses: $.model.presses + 1 }),
  },
  view: (h, model) =>
    h.region.at(10, 64, 0).children(
      h.box.from(0, 0, 0).to(4, 0, 4).block("minecraft:stone").on("click", (): Message => Message.Clicked()),
      // A display inside a region, a block inside a display's world, and the board's text that changes.
      h.textDisplay.at(12, 66, 2).children(`time ${model.time}`),
      model.shown && h.region(h.block.at(2, 1, 2).block("minecraft:lantern"), h.blockDisplay.at(12, 67, 2).block("minecraft:clock")),
      h.interaction.at(12, 65, 2).size(1, 1).on("click", (): Message => Message.Pressed()),
      ...(model.swapped
        ? [h.block.at(4, 1, 4).block("minecraft:gold_block").key("b"), h.block.at(0, 1, 0).block("minecraft:diamond_block").key("a")]
        : [h.block.at(0, 1, 0).block("minecraft:diamond_block").key("a"), h.block.at(4, 1, 4).block("minecraft:gold_block").key("b")]),
    ),
});

const run = <A>(steps: (root: Renderer.Root<typeof Model.Type, Message, {}>, world: Host.WorldHost, scene: SceneHost.Scene, ops: Array<SceneHost.Op>, commits: Array<ReadonlyArray<Host.SectionChange>>) => Effect.Effect<A>) => {
  const ops: Array<SceneHost.Op> = [];
  const commits: Array<ReadonlyArray<Host.SectionChange>> = [];
  const world = Host.make((changes) => commits.push(changes));
  const scene = SceneHost.make((flushed) => ops.push(...flushed));
  const place = Place.host({ renderer: world.host, container: world.container }, { renderer: scene.host, container: scene.container }, "lobby");
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const root = yield* Renderer.mount(Station, {}, place.container);
    yield* settle;
    return yield* steps(root, world, scene, ops, commits);
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each test is an entry point: the station, mounted on its own host.
  }).pipe(Effect.provide(Renderer.layer(place.host)))));
};

const settle = Effect.sleep("5 millis");
const at = (world: Host.WorldHost, x: number, y: number, z: number) => Block.keyOf(world.blockAt(x, y, z));
const spawned = (ops: ReadonlyArray<SceneHost.Op>) => Array.filter(ops, (op) => op._tag === "Spawn");

describe("Composite host", () => {
  test("blocks go to the world host, turned by their regions; displays to the scene, in the place's world", () =>
    run((_root, world, _scene, ops) =>
      Effect.sync(() => {
        expect(at(world, 10, 64, 0)).toBe("minecraft:stone");
        expect(at(world, 12, 65, 2)).toBe("minecraft:lantern");
        expect(at(world, 10, 65, 0)).toBe("minecraft:diamond_block");
        const things = spawned(ops);
        expect(Array.map(things, (op) => op._tag === "Spawn" && op.tag)).toEqual(["textDisplay", "blockDisplay", "interaction"]);
        expect(Array.every(things, (op) => op._tag === "Spawn" && op.scope.world === "lobby")).toBe(true);
        expect(things[0]?._tag === "Spawn" && things[0].props["text"]).toEqual(["time 0"]);
      })));

  test("a change reaches only the host of what changed", () =>
    run((root, _world, _scene, ops, commits) =>
      Effect.gen(function* () {
        const before = { ops: ops.length, commits: commits.length };
        root.send(Message.Tick());
        yield* settle;
        expect(commits.length).toBe(before.commits);
        expect(ops.slice(before.ops)).toEqual([expect.objectContaining({ _tag: "Update", tag: "textDisplay", props: { text: ["time 1"] } })]);
      })));

  test("what is removed goes from both hosts, and moved blocks keep their places", () =>
    run((root, world, _scene, ops) =>
      Effect.gen(function* () {
        root.send(Message.Swap());
        yield* settle;
        expect(at(world, 10, 65, 0)).toBe("minecraft:diamond_block");
        expect(at(world, 14, 65, 4)).toBe("minecraft:gold_block");
        const before = ops.length;
        root.send(Message.Hide());
        yield* settle;
        expect(at(world, 12, 65, 2)).toBe("minecraft:air");
        expect(Array.map(ops.slice(before), (op) => `${op._tag} ${op.tag}`)).toEqual(["Despawn blockDisplay"]);
      })));

  test("a click on a block and one on a display each reach their element", () =>
    run((root, world, scene, ops) =>
      Effect.gen(function* () {
        expect(world.fire(11, 64, 1, "click", { player: alex, position: { x: 11, y: 64, z: 1 }, face: "up", hand: "main" })).toBe(true);
        const interaction = Array.findFirst(spawned(ops), (op) => op.tag === "interaction");
        expect(interaction._tag).toBe("Some");
        if (interaction._tag === "Some") scene.fire(interaction.value.id, "click", { player: Minecraft.PlayerId.make(alex), hand: "main", attack: false });
        yield* settle;
        expect(root.model()?.clicks).toBe(1);
        expect(root.model()?.presses).toBe(1);
      })));
});
