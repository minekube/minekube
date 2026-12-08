import * as Block from "../world/Block.ts";
import * as Material from "../world/Material.ts";

// Materials that read as built, not filled: walls of a few bricks mixed by noise, aged copper patchy where rain ran,
// floors of two pale stones. Each with the stairs and slabs that finish its edges, so details match their wall.

/** A material and the stairs, slab and wall blocks of the same look, for trims and curves. */
export interface Kit {
  readonly block: Material.Material;
  readonly stairs: Material.Material;
  readonly slab: Material.Material;
}

/** Tuff brick walls, a few polished and chiseled blocks among them. */
export const tuff: Kit = {
  block: Material.mix([["minecraft:tuff_bricks", 12], ["minecraft:polished_tuff", 2], ["minecraft:chiseled_tuff_bricks", 1]], { grain: 1, seed: 11 }),
  stairs: "minecraft:tuff_brick_stairs",
  slab: "minecraft:tuff_brick_slab",
};

/** The smooth face of tuff, for recesses and plinths. */
export const polishedTuff: Kit = { block: "minecraft:polished_tuff", stairs: "minecraft:polished_tuff_stairs", slab: "minecraft:polished_tuff_slab" };

/** Copper long out in the weather: mostly verdigris, weathered where it is sheltered. */
export const agedCopper: Kit = {
  block: Material.mix([["minecraft:oxidized_cut_copper", 5], ["minecraft:weathered_cut_copper", 3]], { grain: 3, seed: 5 }),
  stairs: Material.mix([["minecraft:oxidized_cut_copper_stairs", 5], ["minecraft:weathered_cut_copper_stairs", 3]], { grain: 3, seed: 5 }),
  slab: Material.mix([["minecraft:oxidized_cut_copper_slab", 5], ["minecraft:weathered_cut_copper_slab", 3]], { grain: 3, seed: 5 }),
};

/** Copper kept bright indoors, for frames close to the eye. */
export const brightCopper: Kit = { block: "minecraft:cut_copper", stairs: "minecraft:cut_copper_stairs", slab: "minecraft:cut_copper_slab" };

/** Pale floor: calcite with polished diorite in large soft patches. */
export const paleFloor: Material.Material = Material.mix([["minecraft:calcite", 7], ["minecraft:polished_diorite", 3]], { grain: 4, seed: 3 });

/** Dark inlay lines and track beds. */
export const darkInlay: Material.Material = "minecraft:smooth_basalt";

/** The pale upper walls: calcite with a little diorite. */
export const calcite: Kit = {
  block: "minecraft:calcite",
  stairs: "minecraft:diorite_stairs",
  slab: "minecraft:diorite_slab",
};

/** Glass, clear. */
export const glass: Material.Material = "minecraft:glass";

/** Copper grates, aged like the ribs: what light shines through. */
export const grate: Material.Material = Material.mix([["minecraft:oxidized_copper_grate", 2], ["minecraft:weathered_copper_grate", 1]], { grain: 2, seed: 9 });

/** A lit copper bulb, aged. */
export const bulb = Block.of("minecraft:oxidized_copper_bulb", { lit: "true" });

/** Dark wood for counters and doors. */
export const darkOak: Kit = { block: "minecraft:dark_oak_planks", stairs: "minecraft:dark_oak_stairs", slab: "minecraft:dark_oak_slab" };
