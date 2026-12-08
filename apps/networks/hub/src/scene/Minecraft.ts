import { Array, Schema } from "effect";
import { View } from "effect/ui";

// The Minecraft vocabulary: what a view shows players in the world, on any platform. Display entities (text, blocks,
// items), pictures on walls of maps, interaction boxes that take clicks, the boss bar, the action bar, titles,
// dialogs and the tab list, each for everyone in a world or, inside a `viewer`, for one player only. Props are plain
// data, as these Schemas describe, so Stories assert on them and recordings show them. `Host.ts` turns a rendered
// view into the few changes a platform applies; a platform adapter (`minestom.ts`) applies them to its entities.
// Built in the hub first; it moves to @minekube/runtime once it has proven itself, so nothing here knows the hub.

/** A point or a vector in the world, in blocks. */
export const Vec3 = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite });
export type Vec3 = typeof Vec3.Type;

/** Which way an entity faces: yaw 0 looks south (+z), 90 west, 180 north; pitch 0 straight ahead, 90 down. */
export const Facing = Schema.Struct({ yaw: Schema.Finite, pitch: Schema.Finite });
export type Facing = typeof Facing.Type;

/** A rotation as a unit quaternion. */
export const Quaternion = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite, w: Schema.Finite });
export type Quaternion = typeof Quaternion.Type;

/** No rotation. */
export const identity: Quaternion = { x: 0, y: 0, z: 0, w: 1 };

/** A rotation by `degrees` around `axis`, which need not be of length 1: `rotation({ degrees: 90, axis: { x: 0, y: 1, z: 0 } })`. */
export const rotation = ({ degrees, axis: { x, y, z } }: { readonly degrees: number; readonly axis: Vec3 }): Quaternion => {
  const length = Math.hypot(x, y, z);
  const half = (degrees * Math.PI) / 360;
  const sin = Math.sin(half) / (length === 0 ? 1 : length);
  return { x: x * sin, y: y * sin, z: z * sin, w: Math.cos(half) };
};

/**
 * A display's transformation around its position, as the client applies it: translate, rotate left, scale, rotate
 * right. A change animates over the display's `interpolate` ticks.
 */
export const Transform = Schema.Struct({
  translation: Vec3,
  leftRotation: Quaternion,
  scale: Vec3,
  rightRotation: Quaternion,
});
export type Transform = typeof Transform.Type;

/** No transformation. */
export const untransformed: Transform = { translation: { x: 0, y: 0, z: 0 }, leftRotation: identity, scale: { x: 1, y: 1, z: 1 }, rightRotation: identity };

/** How a display turns to face the player: not at all, around one axis, or fully. */
export const Billboard = Schema.Literals(["fixed", "vertical", "horizontal", "center"]);
export type Billboard = typeof Billboard.Type;

/** The alignment of a text display's lines. */
export const TextAlignment = Schema.Literals(["left", "center", "right"]);
export type TextAlignment = typeof TextAlignment.Type;

/** Minecraft's sixteen named text colors. */
export const NamedColor = Schema.Literals([
  "black", "dark_blue", "dark_green", "dark_aqua", "dark_red", "dark_purple", "gold", "gray",
  "dark_gray", "blue", "green", "aqua", "red", "light_purple", "yellow", "white",
]);
export type NamedColor = typeof NamedColor.Type;

/** A text color: a named one, or `#rrggbb`. */
export const Color = Schema.Union([NamedColor, Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/))]);
export type Color = typeof Color.Type;

/** A block as Minecraft names its state: its key and, in brackets, any properties, `minecraft:oak_stairs[facing=east]`. */
export const BlockState = Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]+:[a-z0-9_./-]+(\[[a-z0-9_]+=[a-z0-9_]+(,[a-z0-9_]+=[a-z0-9_]+)*\])?$/));
export type BlockState = typeof BlockState.Type;

/** An item by its key, `minecraft:trial_key`. */
export const ItemKey = Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/));
export type ItemKey = typeof ItemKey.Type;

/** A player, by the UUID Mojang (or, offline, the server) gave them, in its usual string form. */
export const PlayerId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/));
export type PlayerId = typeof PlayerId.Type;

/** What clicking text does: open a link, copy, run or suggest a command. */
export const TextClick = Schema.Union([
  Schema.TaggedStruct("OpenUrl", { url: Schema.String }),
  Schema.TaggedStruct("Copy", { text: Schema.String }),
  Schema.TaggedStruct("RunCommand", { command: Schema.String }),
  Schema.TaggedStruct("SuggestCommand", { command: Schema.String }),
]);
export type TextClick = typeof TextClick.Type;

/** The style a `span` gives its text; what it leaves out it inherits. */
export const TextStyle = Schema.Struct({
  color: Schema.optionalKey(Color),
  bold: Schema.optionalKey(Schema.Boolean),
  italic: Schema.optionalKey(Schema.Boolean),
  underlined: Schema.optionalKey(Schema.Boolean),
  strikethrough: Schema.optionalKey(Schema.Boolean),
  obfuscated: Schema.optionalKey(Schema.Boolean),
  font: Schema.optionalKey(Schema.String),
  click: Schema.optionalKey(TextClick),
  hover: Schema.optionalKey(Schema.String),
});
export type TextStyle = typeof TextStyle.Type;

/** Rich text as a text parent holds it: strings, and spans with a style around more text. */
export type Text = ReadonlyArray<string | Run>;
/** A run of text with a style, as a `span` makes it. */
export interface Run {
  readonly style: TextStyle;
  readonly children: Text;
}
export const Text: Schema.Codec<Text> = Schema.Array(Schema.Union([
  Schema.String,
  Schema.Struct({ style: TextStyle, children: Schema.suspend((): Schema.Codec<Text> => Text) }),
]));

/** The text as a plain string, styles left out. */
export const plain = (text: Text): string => Array.join(Array.map(text, (part) => (typeof part === "string" ? part : plain(part.children))), "");

/** The boss bar's color and its notches. */
export const BossBarColor = Schema.Literals(["pink", "blue", "red", "green", "yellow", "purple", "white"]);
export type BossBarColor = typeof BossBarColor.Type;
export const BossBarOverlay = Schema.Literals(["progress", "notched_6", "notched_10", "notched_12", "notched_20"]);
export type BossBarOverlay = typeof BossBarOverlay.Type;

/** A player clicked an `interaction`: `attack` for a left click, else a right click with `hand`. */
export const Click = Schema.Struct({
  player: PlayerId,
  hand: Schema.Literals(["main", "off"]),
  attack: Schema.Boolean,
});
export type Click = typeof Click.Type;

/** A player chose a dialog's `button`; `values` are the dialog's inputs as they submitted them. */
export const DialogSubmit = Schema.Struct({
  player: PlayerId,
  values: Schema.Record(Schema.String, Schema.String),
});
export type DialogSubmit = typeof DialogSubmit.Type;

/** What a dialog button does: copy text, open a link, send its `click` event, or only close the dialog. */
export const ButtonAction = Schema.Union([
  Schema.TaggedStruct("Copy", { text: Schema.String }),
  Schema.TaggedStruct("OpenUrl", { url: Schema.String }),
  Schema.TaggedStruct("Event", {}),
  Schema.TaggedStruct("Close", {}),
]);
export type ButtonAction = typeof ButtonAction.Type;

/** A dialog button as the platform receives it: its node id, label, action, and whether it is the exit button. */
export interface DialogButton {
  readonly id: number;
  readonly label: Text;
  readonly tooltip: string | undefined;
  readonly width: number;
  readonly action: ButtonAction;
  readonly exit: boolean;
}

/**
 * The types a platform binds once: its world, for `world`. Game code never names them; the platform's vocabulary
 * fixes them, so `h.world.instance(instance)` takes the platform's own world.
 */
export interface Platform {
  readonly World: unknown;
}

// The builders. Each method sets a prop and returns a copy, as Effect UI's builders do.

type Builder = View.ElementBuilder<any, any, any, any>;

/** An element of this vocabulary that holds no children. */
export class Leaf<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out N = unknown,
  out Tag extends string = string,
> extends View.ElementBuilder<Msg, R, E, N, Tag> {
  /** Phantom: keeps the class through `View.WithRequirements`. */
  declare readonly "~With"?: Leaf<Msg, R | this["~Add"], E, N, Tag>;
}

/** Adds `inputs` to `builder`, text only where the vocabulary lets it. */
const content = <B extends Builder>(builder: B, inputs: ReadonlyArray<View.Input<any, unknown>>): B =>
  Array.contains(textParents, builder.tag) ? View.withContent(builder, inputs) : View.withNoTextContent(builder, inputs, { name, textParents });

/** An element of this vocabulary that holds children: text where `textParents` allows it, elements elsewhere. */
export class Branch<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out N = unknown,
  out Tag extends string = string,
> extends Leaf<Msg, R, E, N, Tag> {
  /** Phantom: keeps `children` through `View.WithRequirements`. */
  declare readonly "~With"?: Branch<Msg, R | this["~Add"], E, N, Tag>;
  /** Adds children after the ones the builder holds. */
  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(this: This, ...inputs: C): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return content(this, inputs);
  }
}

/** What displays and interactions share: where they are, which way they face. */
export class Placed<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out N = unknown,
  out Tag extends string = string,
> extends Leaf<Msg, R, E, N, Tag> {
  declare readonly "~With"?: Placed<Msg, R | this["~Add"], E, N, Tag>;
  /** Where the element is, in blocks. A display's text, block or item is centred there. */
  at(x: number, y: number, z: number): this {
    return this.prop("position", { x, y, z });
  }
  /** Which way it faces; a display whose `billboard` isn't `fixed` turns to the player instead. */
  facing(yaw: number, pitch = 0): this {
    return this.prop("facing", { yaw, pitch });
  }
  /** Moves from one `at` to the next over `ticks` on the client (up to 59; 0 jumps). */
  glide(ticks: number): this {
    return this.prop("glide", ticks);
  }
}

/** The transformation a builder holds so far, each part defaulted. */
const transformOf = (builder: Builder): Transform => {
  const current = builder.elementProps["transform"];
  return Schema.is(Transform)(current) ? current : untransformed;
};

/** What every display has: its transformation, how it faces the player, its light, how far it shows. */
export class Display<
  out Msg,
  out R = never,
  in out E = Record<string, unknown>,
  in out N = unknown,
  out Tag extends string = string,
> extends Placed<Msg, R, E, N, Tag> {
  declare readonly "~With"?: Display<Msg, R | this["~Add"], E, N, Tag>;
  /** Sets parts of the transformation; `scale`, `translate` and `rotate` set one part each. */
  transform(transform: Partial<Transform>): this {
    return this.prop("transform", { ...transformOf(this), ...transform });
  }
  /** Scales the display, the same on all axes or each its own. */
  scale(scale: number | readonly [number, number, number]): this {
    const [x, y, z] = typeof scale === "number" ? [scale, scale, scale] : scale;
    return this.transform({ scale: { x, y, z } });
  }
  /** Moves the display relative to `at`, before it is rotated and scaled. */
  translate(x: number, y: number, z: number): this {
    return this.transform({ translation: { x, y, z } });
  }
  /** Rotates the display around its position (its left rotation); `rotation` makes one from an angle and axis. */
  rotate(rotation: Quaternion): this {
    return this.transform({ leftRotation: rotation });
  }
  /** Animates every change of the transformation over `ticks` on the client. */
  interpolate(ticks: number): this {
    return this.prop("interpolate", ticks);
  }
  billboard(billboard: Billboard): this {
    return this.prop("billboard", billboard);
  }
  /** Fixed light, 0 to 15, instead of the light where it is. */
  brightness(block: number, sky: number): this {
    return this.prop("brightness", { block, sky });
  }
  /** How far away it still shows, as a factor of the client's entity distance (1 by default). */
  viewRange(range: number): this {
    return this.prop("viewRange", range);
  }
  /** An outline in `rgb` (0xRRGGBB), seen through blocks. */
  glow(rgb: number): this {
    return this.prop("glow", rgb);
  }
}

/** `textDisplay`: its text is its children, strings and `span`s. */
export class TextDisplay<out Msg, out R = never, in out N = unknown> extends Display<Msg, R, {}, N, "textDisplay"> {
  declare readonly "~With"?: TextDisplay<Msg, R | this["~Add"], N>;
  children<This, const C extends ReadonlyArray<View.Input<Msg, unknown>>>(this: This, ...inputs: C): View.WithRequirements<This, View.Requirements<C[number]>>;
  children(...inputs: ReadonlyArray<View.Input<Msg, unknown>>): unknown {
    return content(this, inputs);
  }
  /** The background behind the text as 0xAARRGGBB; 0 for none. Without it, Minecraft's translucent gray. */
  background(argb: number): this {
    return this.prop("background", argb);
  }
  /** Whether the text has a shadow. */
  shadow(shadow: boolean): this {
    return this.prop("shadow", shadow);
  }
  /** The width in pixels at which lines wrap (200 by default). */
  lineWidth(pixels: number): this {
    return this.prop("lineWidth", pixels);
  }
  /** Whether the text shows through blocks. */
  seeThrough(seeThrough: boolean): this {
    return this.prop("seeThrough", seeThrough);
  }
  align(alignment: TextAlignment): this {
    return this.prop("alignment", alignment);
  }
  /** The text's opacity, 0 to 1. */
  opacity(opacity: number): this {
    return this.prop("opacity", opacity);
  }
}

/** `blockDisplay`: a block, any state, without being one. */
export class BlockDisplay<out Msg, out R = never, in out N = unknown> extends Display<Msg, R, {}, N, "blockDisplay"> {
  declare readonly "~With"?: BlockDisplay<Msg, R | this["~Add"], N>;
  block(block: BlockState): this {
    return this.prop("block", block);
  }
}

/** `itemDisplay`: an item, as it is held, worn or lies on the ground. */
export class ItemDisplay<out Msg, out R = never, in out N = unknown> extends Display<Msg, R, {}, N, "itemDisplay"> {
  declare readonly "~With"?: ItemDisplay<Msg, R | this["~Add"], N>;
  item(item: ItemKey): this {
    return this.prop("item", item);
  }
}

/** `interaction`: an invisible box that takes clicks, as `click` events. */
export class Interaction<out Msg, out R = never, in out N = unknown> extends Placed<Msg, R, { readonly click: Click }, N, "interaction"> {
  declare readonly "~With"?: Interaction<Msg, R | this["~Add"], N>;
  /** The box's width (on x and z) and height, in blocks, from `at` up. */
  size(width: number, height: number): this {
    return this.prop("size", { width, height });
  }
}

/**
 * `picture`: an image on a wall of maps, `columns` by `rows` blocks of 128 by 128 pixels, its middle `at`, facing
 * where `facing`'s yaw points to (rounded to south, west, north or east). The image is scaled to fill it, in the colors
 * maps have; its transparent pixels show what is behind. Maps hang in item frames, a block each, so the picture snaps to
 * the grid: its plane to the block face nearest `at`, its tiles to whole blocks.
 */
export class Picture<out Msg, out R = never, in out N = unknown> extends Placed<Msg, R, {}, N, "picture"> {
  declare readonly "~With"?: Picture<Msg, R | this["~Add"], N>;
  /** The image: a PNG or JPEG as a `data:` URL, such as Vite's `?inline` import gives. */
  image(url: string): this {
    return this.prop("image", url);
  }
  /** How many blocks wide and high it is (1 by 1 by default). */
  size(columns: number, rows: number): this {
    return this.prop("size", { columns, rows });
  }
}

/** `viewer`: its children exist for one player only; `scale` sets that player's size. */
export class Viewer<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "viewer"> {
  declare readonly "~With"?: Viewer<Msg, R | this["~Add"], N>;
  player(player: PlayerId): this {
    return this.attr("player", player);
  }
  /** The player's size: 1 as usual, 0.0625 to 16. */
  scale(scale: number): this {
    return this.prop("scale", scale);
  }
}

/** `world`: its children are in this world of the platform. */
export class World<out Msg, P extends Platform, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "world"> {
  declare readonly "~With"?: World<Msg, P, R | this["~Add"], N>;
  instance(world: P["World"]): this {
    return this.prop("world", world);
  }
}

/** `bossBar`: the bar at the top of the screen; its title is its children. */
export class BossBar<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "bossBar"> {
  declare readonly "~With"?: BossBar<Msg, R | this["~Add"], N>;
  /** How full the bar is, 0 to 1. */
  progress(progress: number): this {
    return this.prop("progress", progress);
  }
  color(color: BossBarColor): this {
    return this.prop("color", color);
  }
  overlay(overlay: BossBarOverlay): this {
    return this.prop("overlay", overlay);
  }
}

/** `actionBar`: the line above the hotbar, kept there for as long as the element is. */
export class ActionBar<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "actionBar"> {
  declare readonly "~With"?: ActionBar<Msg, R | this["~Add"], N>;
}

/** `title`: the big text in the middle of the screen, shown when it appears or changes. */
export class Title<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "title"> {
  declare readonly "~With"?: Title<Msg, R | this["~Add"], N>;
  subtitle(subtitle: string): this {
    return this.prop("subtitle", subtitle);
  }
  /** Fade in, stay and fade out, in ticks (10, 70 and 20 by default). */
  times(fadeIn: number, stay: number, fadeOut: number): this {
    return this.prop("times", { fadeIn, stay, fadeOut });
  }
}

/** `dialog`: a native form, open for as long as the element is; its text is its body, its `button`s below. */
export class Dialog<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "dialog"> {
  declare readonly "~With"?: Dialog<Msg, R | this["~Add"], N>;
  /** The title at the top. */
  heading(title: string): this {
    return this.prop("title", title);
  }
  /** The buttons side by side, in this many columns (2 by default). */
  columns(columns: number): this {
    return this.prop("columns", columns);
  }
  /** The body's width in pixels (200 by default). */
  width(pixels: number): this {
    return this.prop("width", pixels);
  }
  /** Whether Escape closes it (true by default). */
  closable(closable: boolean): this {
    return this.prop("closable", closable);
  }
}

/** `button`: a dialog's button; its label is its children. Copies, opens a link, or sends `click`. */
export class Button<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, { readonly click: DialogSubmit }, N, "button"> {
  declare readonly "~With"?: Button<Msg, R | this["~Add"], N>;
  /** Copies `text` to the player's clipboard. */
  copy(text: string): this {
    return this.prop("action", { _tag: "Copy", text });
  }
  /** Opens `url`, after the player confirms. */
  link(url: string): this {
    return this.prop("action", { _tag: "OpenUrl", url });
  }
  /** The text shown when the player points at it. */
  tooltip(tooltip: string): this {
    return this.prop("tooltip", tooltip);
  }
  /** Its width in pixels (150 by default). */
  width(pixels: number): this {
    return this.prop("width", pixels);
  }
  /** Makes it the button below the others that closes the dialog, as Escape does. */
  exit(): this {
    return this.prop("exit", true);
  }
}

/** `tabList`: what players see above and below the player list while they hold Tab, its `header` and `footer`. */
export class TabList<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "tabList"> {
  declare readonly "~With"?: TabList<Msg, R | this["~Add"], N>;
}

/** `header`: a tab list's text above the players. */
export class Header<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "header"> {
  declare readonly "~With"?: Header<Msg, R | this["~Add"], N>;
}

/** `footer`: a tab list's text below the players. */
export class Footer<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "footer"> {
  declare readonly "~With"?: Footer<Msg, R | this["~Add"], N>;
}

/**
 * `listEntry`: how a player shows in the tab list, for every player: its children are the name shown, `order` sorts
 * the list (highest first). Without one, a player shows by their username.
 */
export class ListEntry<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "listEntry"> {
  declare readonly "~With"?: ListEntry<Msg, R | this["~Add"], N>;
  player(player: PlayerId): this {
    return this.prop("player", player);
  }
  /** Where the player stands in the list: higher first, 0 by default. */
  order(order: number): this {
    return this.prop("order", order);
  }
}

/** `span`: text with a style, inside any text parent. */
export class Span<out Msg, out R = never, in out N = unknown> extends Branch<Msg, R, {}, N, "span"> {
  declare readonly "~With"?: Span<Msg, R | this["~Add"], N>;
  color(color: Color): this {
    return this.prop("color", color);
  }
  bold(bold = true): this {
    return this.prop("bold", bold);
  }
  italic(italic = true): this {
    return this.prop("italic", italic);
  }
  underlined(underlined = true): this {
    return this.prop("underlined", underlined);
  }
  strikethrough(strikethrough = true): this {
    return this.prop("strikethrough", strikethrough);
  }
  obfuscated(obfuscated = true): this {
    return this.prop("obfuscated", obfuscated);
  }
  font(font: string): this {
    return this.prop("font", font);
  }
  /** What clicking it does, where text takes clicks (chat, dialogs, books). */
  click(click: TextClick): this {
    return this.prop("click", click);
  }
  hover(text: string): this {
    return this.prop("hover", text);
  }
}

/** The vocabulary's name, which a host lists to show it. */
export const name = "minecraft";

/** The only tags that hold text. */
export const textParents: ReadonlyArray<string> = ["textDisplay", "bossBar", "actionBar", "title", "dialog", "button", "header", "footer", "listEntry", "span"];

/** The element names on `h`, bound to the message type and the platform. */
export interface Tags<Msg, P extends Platform> {
  readonly viewer: View.Shorthand<Viewer<Msg>>;
  readonly world: View.Shorthand<World<Msg, P>>;
  readonly textDisplay: View.Shorthand<TextDisplay<Msg>>;
  readonly blockDisplay: BlockDisplay<Msg>;
  readonly itemDisplay: ItemDisplay<Msg>;
  readonly interaction: Interaction<Msg>;
  readonly picture: Picture<Msg>;
  readonly bossBar: View.Shorthand<BossBar<Msg>>;
  readonly actionBar: View.Shorthand<ActionBar<Msg>>;
  readonly title: View.Shorthand<Title<Msg>>;
  readonly dialog: View.Shorthand<Dialog<Msg>>;
  readonly button: View.Shorthand<Button<Msg>>;
  readonly tabList: View.Shorthand<TabList<Msg>>;
  readonly header: View.Shorthand<Header<Msg>>;
  readonly footer: View.Shorthand<Footer<Msg>>;
  readonly listEntry: ListEntry<Msg>;
  readonly span: View.Shorthand<Span<Msg>>;
}

/** The root builders, one per tag, shared by every render. */
export const tags: Readonly<Record<string, View.ElementBuilder<any, any, any, any>>> = {
  viewer: View.shorthand(new Viewer("viewer")),
  world: View.shorthand(new World("world")),
  textDisplay: View.shorthand(new TextDisplay("textDisplay")),
  blockDisplay: new BlockDisplay("blockDisplay"),
  itemDisplay: new ItemDisplay("itemDisplay"),
  interaction: new Interaction("interaction"),
  picture: new Picture("picture"),
  bossBar: View.shorthand(new BossBar("bossBar")),
  actionBar: View.shorthand(new ActionBar("actionBar")),
  title: View.shorthand(new Title("title")),
  dialog: View.shorthand(new Dialog("dialog")),
  button: View.shorthand(new Button("button")),
  tabList: View.shorthand(new TabList("tabList")),
  header: View.shorthand(new Header("header")),
  footer: View.shorthand(new Footer("footer")),
  listEntry: new ListEntry("listEntry"),
  span: View.shorthand(new Span("span")),
};

/** The type-level vocabulary for platform `P`, mounted on a host that `Host` marks. */
export interface Elements<P extends Platform = Platform, Host = never> extends View.Elements {
  readonly Tags: Tags<this["Msg"], P>;
  readonly Host: Host;
}

/** The vocabulary for platform `P`, as `Component.withElements` takes it. */
export const vocabulary = <P extends Platform>(): View.Vocabulary<Elements<P>> => ({ name, tags, textParents });

/** The view helper of the vocabulary, for view functions shared between components: `<M>(h: Minecraft.H<M>, ...)`. */
export type H<Msg, P extends Platform = Platform> = View.WithTags<Msg, unknown, Elements<P>>;
