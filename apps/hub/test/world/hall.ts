import { Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import * as Material from "../../src/world/Material.ts";
import * as World from "../../src/world/World.ts";

// The hall the world renderer's benchmarks render, in Bun (`hall.bench.ts`) and on Minestom (`minestom/bench.ts`).

export const Message = UiSchema.TaggedEnum({ Swap: {}, Nothing: {} });

const stones = Material.mix([["minecraft:stone_bricks", 6], ["minecraft:cracked_stone_bricks", 3], ["minecraft:mossy_stone_bricks", 1]], { grain: 2 });

/** A hall of about 100k blocks: a thick floor, two walls and a smooth vault, and a carpet of 10k blocks that swaps. */
export const Hall = Component.withElements(World.vocabulary)({ name: "Hall", model: Schema.Struct({ swapped: Schema.Boolean, nothing: Schema.Int }), message: Message }).make({
  init: () => ({ swapped: false, nothing: 0 }),
  update: { Swap: ($) => $.evolve({ swapped: !$.model.swapped }), Nothing: ($) => $.evolve({ nothing: $.model.nothing + 1 }) },
  view: (h, model) =>
    h.region(
      h.box.from(-48, 60, -64).to(47, 63, 63).block(stones),
      h.box.from(-48, 64, -64).to(-47, 76, 63).block("minecraft:tuff_bricks"),
      h.box.from(46, 64, -64).to(47, 76, 63).block("minecraft:tuff_bricks"),
      h.vault.from(-48, 77, -64).to(47, 77, 63).thickness(2).block("minecraft:oxidized_cut_copper")
        .smooth("minecraft:oxidized_cut_copper_stairs", "minecraft:oxidized_cut_copper_slab"),
      h.box.from(-40, 64, -60).to(39, 64, 64).block(model.swapped ? "minecraft:polished_diorite" : "minecraft:calcite"),
    ),
});

