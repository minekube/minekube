import { Array, Schema } from "effect";
import { View } from "effect/ui";
import * as Block from "./Block.ts";
import * as Material from "./Material.ts";
import * as Structure from "./Structure.ts";

// The world vocabulary: blocks as a view. A view describes a world, or part of one, as shapes (a block, a box, a line,
// an arc, a vault, a cylinder, a structure from a file) in regions that move, turn and mirror what they hold, like
// web UI describes a page. Later siblings paint over earlier ones, as on a canvas; a `replace` paints its shapes only
// where the world below matches. Props are plain data, as these Schemas describe, so tests assert on them and the
// host rasterizes each shape once per change of its props. Any element takes `click`, `break` and `step` events for
// the blocks it shows.
//
// Built in the hub first; it moves to the SDK once it has proven itself, so nothing here knows the hub.

/** A block position, in whole blocks. */
export const Vec3 = Schema.Struct({ x: Schema.Int, y: Schema.Int, z: Schema.Int });
export type Vec3 = typeof Vec3.Type;

/** A horizontal axis: the one a vault or an arc runs along. */
export const Horizontal = Schema.Literals(["x", "z"]);
export type Horizontal = typeof Horizontal.Type;

/** An axis. */
export const Axis = Schema.Literals(["x", "y", "z"]);
export type Axis = typeof Axis.Type;

/** How a box is filled: solid; a shell with air inside; its four side walls only; its twelve edges only. */
export const Fill = Schema.Literals(["solid", "hollow", "walls", "edges"]);
export type Fill = typeof Fill.Type;

/** The curve of an arc or a vault: round (a half circle, or a half ellipse when its rise differs), or pointed (gothic). */
export const Profile = Schema.Literals(["round", "pointed"]);
export type Profile = typeof Profile.Type;

/** Where a `replace` lets its shapes paint: where nothing or air is below, where a block is, or over the given blocks. */
export const Mask = Schema.Union([
  Schema.TaggedStruct("Air", {}),
  Schema.TaggedStruct("Solid", {}),
  /** A listed block without properties matches it in any state. */
  Schema.TaggedStruct("Blocks", { blocks: Schema.Array(Block.BlockState) }),
]);
export type Mask = typeof Mask.Type;

/** The blocks that smooth a curve's silhouette: stairs where it steps, slabs where it is half a block. */
export const Smoothing = Schema.Struct({ stairs: Schema.optionalKey(Material.Material), slab: Schema.optionalKey(Material.Material) });

export const BlockProps = Schema.Struct({ position: Vec3, block: Material.Material });
export const BoxProps = Schema.Struct({ from: Vec3, to: Vec3, block: Material.Material, fill: Schema.optionalKey(Fill) });
export const LineProps = Schema.Struct({ from: Vec3, to: Vec3, block: Material.Material });
export const CylinderProps = Schema.Struct({
  center: Vec3,
  radius: Schema.Finite,
  height: Schema.Int,
  axis: Schema.optionalKey(Axis),
  /** A tube this thick; solid without. */
  thickness: Schema.optionalKey(Schema.Finite),
  block: Material.Material,
});
export const ArcProps = Schema.Struct({
  /** The block at the middle of the curve's base line. */
  center: Vec3,
  /** Across, from the center to the outer surface. */
  radius: Schema.Finite,
  /** Up, from the center to the outer surface: `radius` by default, a circle. */
  rise: Schema.optionalKey(Schema.Finite),
  thickness: Schema.optionalKey(Schema.Finite),
  /** The part of the curve, in degrees: 0 across toward +x (or +z), 90 straight up, 180 the other side. */
  from: Schema.optionalKey(Schema.Finite),
  to: Schema.optionalKey(Schema.Finite),
  /** The axis the curve is drawn across from: its plane is the other horizontal axis and up. */
  axis: Horizontal,
  /** How many blocks it runs along `axis`, from the center on. */
  length: Schema.optionalKey(Schema.Int),
  profile: Schema.optionalKey(Profile),
  block: Material.Material,
  smoothing: Schema.optionalKey(Smoothing),
});
export const VaultProps = Schema.Struct({
  /** Two corners of the vault's footprint on its springing line, inclusive; it rises from `from.y`. */
  from: Vec3,
  to: Vec3,
  /** The axis it runs along; by default the longer side of the footprint. */
  axis: Schema.optionalKey(Horizontal),
  /** From the springing line to the outer surface at the crown: half the span by default, a half circle. */
  rise: Schema.optionalKey(Schema.Finite),
  thickness: Schema.optionalKey(Schema.Finite),
  profile: Schema.optionalKey(Profile),
  block: Material.Material,
  smoothing: Schema.optionalKey(Smoothing),
});
export const StructureProps = Schema.Struct({
  /** Where the structure's corner with the smallest coordinates goes. */
  at: Vec3,
  structure: Structure.Structure,
  /** Whether its air carves what is below it, as `/place` does; by default only its blocks are placed. */
  air: Schema.optionalKey(Schema.Boolean),
});
export const RegionProps = Schema.Struct({
  at: Schema.optionalKey(Vec3),
  /** Quarter turns clockwise, seen from above. */
  turns: Schema.optionalKey(Schema.Int),
  /** Mirrors its contents across the axis: `x` swaps east and west, `z` north and south. Before the turn. */
  mirror: Schema.optionalKey(Horizontal),
});
export const ReplaceProps = Schema.Struct({ mask: Mask });
export const ZoneProps = Schema.Struct({ from: Vec3, to: Vec3 });

/** Which face of a block a player clicked. */
export const Face = Schema.Literals(["down", "up", "north", "south", "west", "east"]);
export type Face = typeof Face.Type;

/** A player's UUID in its usual string form. */
export const PlayerId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/));
export type PlayerId = typeof PlayerId.Type;

/**
 * A player and a block an element shows: `click` uses it (right click), `break` hits it (left click), `step` walks
 * onto it (face `up`, the main hand).
 */
export const BlockEvent = Schema.Struct({ player: PlayerId, position: Vec3, face: Face, hand: Schema.Literals(["main", "off"]) });
export type BlockEvent = typeof BlockEvent.Type;

/** A player and the block their feet are in: `enter` when they come into a zone, `leave` when they go out. */
export const ZoneEvent = Schema.Struct({ player: PlayerId, position: Vec3 });
export type ZoneEvent = typeof ZoneEvent.Type;

/** The events every element of this vocabulary takes; only zones send `enter` and `leave`. */
export interface Events {
  readonly click: BlockEvent;
  readonly break: BlockEvent;
  readonly step: BlockEvent;
  readonly enter: ZoneEvent;
  readonly leave: ZoneEvent;
}

type Builder = View.ElementBuilder<any, any, any, any>;

/** An element of the world: a shape, or a region or replace around shapes. */
export class Element<out Msg, out R = never, in out N = unknown, out Tag extends string = string> extends View.ElementBuilder<Msg, R, Events, N, Tag> {
  declare readonly "~With"?: Element<Msg, R | this["~Add"], N, Tag>;
}

/** A shape made of one material. */
export class Shape<out Msg, out R = never, in out N = unknown, out Tag extends string = string> extends Element<Msg, R, N, Tag> {
  declare readonly "~With"?: Shape<Msg, R | this["~Add"], N, Tag>;
  /** What it is made of: a block (`"minecraft:stone"`, `Block.of(...)`) or a palette (`Material.mix`, `Material.gradient`). */
  block(material: Material.Material): this {
    return this.prop("block", material);
  }
}

const vec = (x: number, y: number, z: number): Vec3 => ({ x, y, z });

/** `block`: one block. */
export class BlockElement<out Msg, out R = never, in out N = unknown> extends Shape<Msg, R, N, "block"> {
  declare readonly "~With"?: BlockElement<Msg, R | this["~Add"], N>;
  at(x: number, y: number, z: number): this {
    return this.prop("position", vec(x, y, z));
  }
}

/** What spans two corners: boxes, lines, vaults. */
export class Spanned<out Msg, out R = never, in out N = unknown, out Tag extends string = string> extends Shape<Msg, R, N, Tag> {
  declare readonly "~With"?: Spanned<Msg, R | this["~Add"], N, Tag>;
  /** The first corner, inclusive. */
  from(x: number, y: number, z: number): this {
    return this.prop("from", vec(x, y, z));
  }
  /** The other corner, inclusive. */
  to(x: number, y: number, z: number): this {
    return this.prop("to", vec(x, y, z));
  }
}

/** `box`: every block between two corners, or its shell, its walls or its edges. */
export class Box<out Msg, out R = never, in out N = unknown> extends Spanned<Msg, R, N, "box"> {
  declare readonly "~With"?: Box<Msg, R | this["~Add"], N>;
  fill(fill: Fill): this {
    return this.prop("fill", fill);
  }
}

/** `line`: the blocks along a straight line between two blocks. */
export class Line<out Msg, out R = never, in out N = unknown> extends Spanned<Msg, R, N, "line"> {
  declare readonly "~With"?: Line<Msg, R | this["~Add"], N>;
}

/** What curves: arcs and vaults. */
export class Curved<out Msg, out R = never, in out N = unknown, out Tag extends string = string> extends Spanned<Msg, R, N, Tag> {
  declare readonly "~With"?: Curved<Msg, R | this["~Add"], N, Tag>;
  /** How thick its shell is, in blocks (1 by default). */
  thickness(thickness: number): this {
    return this.prop("thickness", thickness);
  }
  /** From the springing line to the outer surface at the crown. */
  rise(rise: number): this {
    return this.prop("rise", rise);
  }
  profile(profile: Profile): this {
    return this.prop("profile", profile);
  }
  /** Stairs and slabs where the curve steps and halves, so its silhouette reads smooth. */
  smooth(stairs: Material.Material, slab?: Material.Material): this {
    return this.prop("smoothing", slab === undefined ? { stairs } : { stairs, slab });
  }
}

/** `vault`: a barrel vault over a footprint, its curve across the shorter side. */
export class Vault<out Msg, out R = never, in out N = unknown> extends Curved<Msg, R, N, "vault"> {
  declare readonly "~With"?: Vault<Msg, R | this["~Add"], N>;
  /** The axis it runs along, when not the footprint's longer side. */
  along(axis: Horizontal): this {
    return this.prop("axis", axis);
  }
}

/** `arc`: part of a curve, standing in the plane of up and the horizontal axis across `axis`, run `length` along it. */
export class Arc<out Msg, out R = never, in out N = unknown> extends Curved<Msg, R, N, "arc"> {
  declare readonly "~With"?: Arc<Msg, R | this["~Add"], N>;
  /** The block at the middle of its base line, and its radius across. */
  center(x: number, y: number, z: number): this {
    return this.prop("center", vec(x, y, z));
  }
  radius(radius: number): this {
    return this.prop("radius", radius);
  }
  /** The axis its curve is drawn across from; it runs `length` along it. */
  along(axis: Horizontal, length = 1): this {
    return this.prop("axis", axis).prop("length", length);
  }
  /** The part of the curve, in degrees: 0 is level toward +x (or +z), 90 up, 180 level the other way. */
  between(from: number, to: number): this {
    return this.prop("from", from).prop("to", to);
  }
}

/** `cylinder`: a disc stacked `height` blocks along an axis, solid or a tube. */
export class Cylinder<out Msg, out R = never, in out N = unknown> extends Shape<Msg, R, N, "cylinder"> {
  declare readonly "~With"?: Cylinder<Msg, R | this["~Add"], N>;
  /** The block at the middle of its base. */
  center(x: number, y: number, z: number): this {
    return this.prop("center", vec(x, y, z));
  }
  radius(radius: number): this {
    return this.prop("radius", radius);
  }
  height(height: number): this {
    return this.prop("height", height);
  }
  axis(axis: Axis): this {
    return this.prop("axis", axis);
  }
  thickness(thickness: number): this {
    return this.prop("thickness", thickness);
  }
}

/** `structure`: the blocks of a structure file (`Structure.read`), its smallest corner `at`. */
export class StructureElement<out Msg, out R = never, in out N = unknown> extends Element<Msg, R, N, "structure"> {
  declare readonly "~With"?: StructureElement<Msg, R | this["~Add"], N>;
  at(x: number, y: number, z: number): this {
    return this.prop("at", vec(x, y, z));
  }
  of(structure: Structure.Structure): this {
    return this.prop("structure", structure);
  }
  /** Lets its air carve what is below it. */
  withAir(air = true): this {
    return this.prop("air", air);
  }
}

const content = <B extends Builder>(builder: B, inputs: ReadonlyArray<View.Input<any, unknown>>): B => View.withNoTextContent(builder, inputs, { name, textParents });

/** An element that holds others. */
export class Group<out Msg, out R = never, in out N = unknown, out Tag extends string = string> extends Element<Msg, R, N, Tag> {
  declare readonly "~With"?: Group<Msg, R | this["~Add"], N, Tag>;
  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(this: This, ...inputs: C): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return content(this, inputs);
  }
}

/** `region`: holds shapes in coordinates of its own, moved by `at`, turned and mirrored. */
export class Region<out Msg, out R = never, in out N = unknown> extends Group<Msg, R, N, "region"> {
  declare readonly "~With"?: Region<Msg, R | this["~Add"], N>;
  at(x: number, y: number, z: number): this {
    return this.prop("at", vec(x, y, z));
  }
  /** Quarter turns clockwise, seen from above: 1 turns north to east. */
  turn(turns: number): this {
    return this.prop("turns", turns);
  }
  /** Mirrors across `axis`, before the turn: `x` swaps east and west. */
  mirror(axis: Horizontal): this {
    return this.prop("mirror", axis);
  }
}

/** `replace`: its shapes paint only where the world below them matches. */
export class Replace<out Msg, out R = never, in out N = unknown> extends Group<Msg, R, N, "replace"> {
  declare readonly "~With"?: Replace<Msg, R | this["~Add"], N>;
  /** Only where nothing or air is below. */
  air(): this {
    return this.prop("mask", { _tag: "Air" });
  }
  /** Only where a block is: a palette over a surface that is already there. */
  solid(): this {
    return this.prop("mask", { _tag: "Solid" });
  }
  /** Only over these blocks; one without properties matches it in any state. */
  over(...blocks: ReadonlyArray<Block.Block>): this {
    return this.prop("mask", { _tag: "Blocks", blocks: Array.map(blocks, (block) => (typeof block === "string" ? { id: block } : block)) });
  }
}

/**
 * `zone`: a box of space between two corners (inclusive), turned with its regions, that places no blocks: `enter` and
 * `leave` when a player's feet come into it or go out. What it holds is placed as if it were not there.
 */
export class Zone<out Msg, out R = never, in out N = unknown> extends Group<Msg, R, N, "zone"> {
  declare readonly "~With"?: Zone<Msg, R | this["~Add"], N>;
  from(x: number, y: number, z: number): this {
    return this.prop("from", vec(x, y, z));
  }
  to(x: number, y: number, z: number): this {
    return this.prop("to", vec(x, y, z));
  }
}

/** The vocabulary's name, which a host lists to show it. */
export const name = "world";

/** No element of the world holds text. */
export const textParents: ReadonlyArray<string> = [];

/** The shapes: elements that place blocks. */
export const shapes: ReadonlyArray<string> = ["block", "box", "line", "arc", "vault", "cylinder", "structure"];

/** The element names on `h`, bound to the message type. */
export interface Tags<Msg> {
  readonly block: BlockElement<Msg>;
  readonly box: Box<Msg>;
  readonly line: Line<Msg>;
  readonly arc: Arc<Msg>;
  readonly vault: Vault<Msg>;
  readonly cylinder: Cylinder<Msg>;
  readonly structure: StructureElement<Msg>;
  readonly region: View.Shorthand<Region<Msg>>;
  readonly replace: View.Shorthand<Replace<Msg>>;
  readonly zone: View.Shorthand<Zone<Msg>>;
}

/** The root builders, one per tag, shared by every render. */
export const tags: Readonly<Record<string, View.ElementBuilder<any, any, any, any>>> = {
  block: new BlockElement("block"),
  box: new Box("box"),
  line: new Line("line"),
  arc: new Arc("arc"),
  vault: new Vault("vault"),
  cylinder: new Cylinder("cylinder"),
  structure: new StructureElement("structure"),
  region: View.shorthand(new Region("region")),
  replace: View.shorthand(new Replace("replace")),
  zone: View.shorthand(new Zone("zone")),
};

/** The type-level vocabulary, mounted on a host that `Host` marks. */
export interface Elements<Host = never> extends View.Elements {
  readonly Tags: Tags<this["Msg"]>;
  readonly Host: Host;
}

/** The vocabulary, as `Component.withElements` takes it. */
export const vocabulary: View.Vocabulary<Elements> = { name, tags, textParents };

/** The view helper of the vocabulary, for components shared between views: `<M>(h: World.H<M>, props) => ...`. */
export type H<Msg> = View.WithTags<Msg, unknown, Elements>;
