import { fromJava, Minestom, MinestomServer } from "@minekube/minestom";
import { Mount } from "@minekube/runtime";
import { Array, Effect, Predicate, Queue, Record, Schedule, Schema, type Scope, String } from "effect";
import { dual } from "effect/Function";
import { Component, type Renderer, type View } from "effect/ui";
import { nextTask } from "../kit/Reveal.ts";
import * as Host from "./Host.ts";
import * as Image from "./image.ts";
import * as Minecraft from "./Minecraft.ts";
import * as Palette from "./Palette.ts";

// The Minecraft vocabulary on Minestom: displays and interactions are entities, the boss bar, action bar, titles,
// dialogs and the tab list's header and footer Adventure's, a list entry the player's display name and list order, a
// `viewer`'s scale the player's scale attribute. Everything a flush changes is applied on the runtime's thread at its
// end; clicks and dialog buttons come back as the view's messages. When the revision stops, all of it goes away.

const AbstractDisplayMeta = Java.type("net.minestom.server.entity.metadata.display.AbstractDisplayMeta");
const Alignment = Java.type("net.minestom.server.entity.metadata.display.TextDisplayMeta$Alignment");
const Attribute = Java.type("net.minestom.server.entity.attribute.Attribute");
const BillboardConstraints = Java.type("net.minestom.server.entity.metadata.display.AbstractDisplayMeta$BillboardConstraints");
const Block = Java.type("net.minestom.server.instance.block.Block");
const BlockDisplayMeta = Java.type("net.minestom.server.entity.metadata.display.BlockDisplayMeta");
const BossBar = Java.type("net.kyori.adventure.bossbar.BossBar");
const BossBarColor = Java.type("net.kyori.adventure.bossbar.BossBar$Color");
const BossBarOverlay = Java.type("net.kyori.adventure.bossbar.BossBar$Overlay");
const ClickEvent = Java.type("net.kyori.adventure.text.event.ClickEvent");
const ColorContent = Java.type("net.minestom.server.network.packet.server.play.MapDataPacket$ColorContent");
const DataComponents = Java.type("net.minestom.server.component.DataComponents");
const Direction = Java.type("net.minestom.server.utils.Direction");
const ItemFrameMeta = Java.type("net.minestom.server.entity.metadata.other.ItemFrameMeta");
const MapDataPacket = Java.type("net.minestom.server.network.packet.server.play.MapDataPacket");
const Component_ = Java.type("net.kyori.adventure.text.Component");
const CopyToClipboard = Java.type("net.minestom.server.dialog.DialogAction$CopyToClipboard");
const Custom = Java.type("net.minestom.server.dialog.DialogAction$Custom");
const DialogActionButton = Java.type("net.minestom.server.dialog.DialogActionButton");
const DialogAfterAction = Java.type("net.minestom.server.dialog.DialogAfterAction");
const DialogBodyPlainMessage = Java.type("net.minestom.server.dialog.DialogBody$PlainMessage");
const DialogMetadata = Java.type("net.minestom.server.dialog.DialogMetadata");
const Entity = Java.type("net.minestom.server.entity.Entity");
const EntityType = Java.type("net.minestom.server.entity.EntityType");
const HoverEvent = Java.type("net.kyori.adventure.text.event.HoverEvent");
const InteractionMeta = Java.type("net.minestom.server.entity.metadata.other.InteractionMeta");
const ItemDisplayMeta = Java.type("net.minestom.server.entity.metadata.display.ItemDisplayMeta");
const ItemStack = Java.type("net.minestom.server.item.ItemStack");
const JavaList = Java.type("java.util.List");
const Key = Java.type("net.kyori.adventure.key.Key");
const Material = Java.type("net.minestom.server.item.Material");
const MultiAction = Java.type("net.minestom.server.dialog.Dialog$MultiAction");
const Notice = Java.type("net.minestom.server.dialog.Dialog$Notice");
const NamedTextColor = Java.type("net.kyori.adventure.text.format.NamedTextColor");
const OpenUrl = Java.type("net.minestom.server.dialog.DialogAction$OpenUrl");
const Player = Java.type("net.minestom.server.entity.Player");
const PlayerHand = Java.type("net.minestom.server.entity.PlayerHand");
const Pos = Java.type("net.minestom.server.coordinate.Pos");
const InstanceClass = Java.type("net.minestom.server.instance.Instance");
const UUID = Java.type("java.util.UUID");
const Tag = Java.type("net.minestom.server.tag.Tag");

/** Marks the entities a scene spawned, to remove those a revision that stopped short left behind. */
const spawned = Tag.Boolean("minekube-scene");
const TextColor = Java.type("net.kyori.adventure.text.format.TextColor");
const TextDecoration = Java.type("net.kyori.adventure.text.format.TextDecoration");
const TextDisplayMeta = Java.type("net.minestom.server.entity.metadata.display.TextDisplayMeta");
const Title = Java.type("net.kyori.adventure.title.Title");
const Vec = Java.type("net.minestom.server.coordinate.Vec");

type Instance = net.minestom.server.instance.Instance;
type JComponent = net.kyori.adventure.text.Component;
type JPlayer = net.minestom.server.entity.Player;

/** What Minestom binds in the vocabulary: its worlds are instances. */
export interface Platform {
  readonly World: Instance;
}

/** The Minecraft vocabulary on Minestom; mounting it needs the server. */
export interface Elements extends Minecraft.Elements<Platform, MinestomServer> {}

export const vocabulary: View.Vocabulary<Elements> = Minecraft.vocabulary<Platform>();

/** `Minestom.component` for views in the world: finish a `Component.define(...).logic(...)` with a Minecraft view. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- its signature is effect/ui's `Component.Define`
export const component: Component.Define<Elements> = Component.withElements(vocabulary);

/** The view helper on Minestom, for view functions shared between components. */
export type H<Msg> = Minecraft.H<Msg, Platform>;

/** Where dialog buttons send their `click`: `minekube:scene/<id>`. */
const clickKey = "scene/";

/** Text as an Adventure component. */
export const textComponent = (text: Minecraft.Text): JComponent =>
  Component_.text("").children(JavaList.of(...Array.map(text, (part) => (typeof part === "string" ? Component_.text(part) : run(part)))));

const run = (part: Minecraft.Run): JComponent => {
  const { style } = part;
  let out = textComponent(part.children);
  if (style.color !== undefined) {
    const color = String.startsWith("#")(style.color) ? TextColor.fromHexString(style.color) : NamedTextColor.NAMES.value(style.color);
    if (color !== null) out = out.color(color);
  }
  const decorations = [
    [TextDecoration.BOLD, style.bold],
    [TextDecoration.ITALIC, style.italic],
    [TextDecoration.UNDERLINED, style.underlined],
    [TextDecoration.STRIKETHROUGH, style.strikethrough],
    [TextDecoration.OBFUSCATED, style.obfuscated],
  ] as const;
  for (const [decoration, on] of decorations) if (on !== undefined) out = out.decoration(decoration, on);
  if (style.font !== undefined) {
    const [namespace, value] = String.includes(":")(style.font) ? String.split(style.font, ":") : ["minecraft", style.font];
    out = out.font(Key.key(namespace, value ?? style.font));
  }
  if (style.click !== undefined) {
    const click = style.click;
    out = out.clickEvent(
      click._tag === "OpenUrl"
        ? ClickEvent.openUrl(click.url)
        : click._tag === "Copy"
        ? ClickEvent.copyToClipboard(click.text)
        : click._tag === "RunCommand"
        ? ClickEvent.runCommand(click.command)
        : ClickEvent.suggestCommand(click.command),
    );
  }
  if (style.hover !== undefined) out = out.hoverEvent(HoverEvent.showText(Component_.text(style.hover)));
  return out;
};

/** What the adapter holds for a thing it spawned: its props as last applied, and its entity or boss bar. */
interface Live {
  readonly tag: Host.Thing;
  readonly scope: Host.Scope;
  props: Record<string, unknown>;
  readonly entity?: net.minestom.server.entity.Entity;
  readonly bar?: net.kyori.adventure.bossbar.BossBar;
  /** A picture's frames, and the maps they show. */
  readonly frames?: ReadonlyArray<net.minestom.server.entity.Entity>;
  readonly maps?: ReadonlyArray<net.minestom.server.network.packet.server.play.MapDataPacket>;
}

/** A map is 128 by 128 pixels. */
const mapSize = 128;

/** The map pixels of an image at a size, decoded once: a revision shows the same pictures again and again. */
const pictures = new Map<string, ReadonlyArray<Uint8Array> | undefined>();

/**
 * The tiles of the image `url` on `columns` by `rows` maps, left to right, top to bottom, as map pixels; undefined for
 * an image the JDK can't read.
 */
const tilesOf = (url: string, columns: number, rows: number): ReadonlyArray<Uint8Array> | undefined => {
  const key = `${columns}x${rows}:${url}`;
  if (pictures.has(key)) return pictures.get(key);
  const pixels = Image.decode(url, columns * mapSize, rows * mapSize);
  const tiles = pixels === undefined ? undefined : Array.flatMap(Array.range(0, rows - 1), (row) =>
    Array.map(Array.range(0, columns - 1), (column) => {
      const argb: number[] = [];
      for (let y = 0; y < mapSize; y++) {
        const start = (row * mapSize + y) * pixels.width + column * mapSize;
        for (let x = 0; x < mapSize; x++) argb.push(pixels.argb[start + x] ?? 0);
      }
      return Palette.quantize(argb);
    }));
  pictures.set(key, tiles);
  return tiles;
};

/** The side of a block a frame facing `yaw` hangs on, and the way to the viewer's right. */
const sideOf = (yaw: number) => {
  const quarter = ((Math.round(yaw / 90) % 4) + 4) % 4;
  return [
    { direction: Direction.SOUTH, right: { x: 1, z: 0 } },
    { direction: Direction.WEST, right: { x: 0, z: 1 } },
    { direction: Direction.NORTH, right: { x: -1, z: 0 } },
    { direction: Direction.EAST, right: { x: 0, z: -1 } },
  ][quarter] ?? { direction: Direction.SOUTH, right: { x: 1, z: 0 } };
};

/** `value` as Java's signed byte: the map packet's sizes are unsigned bytes on the wire, and 128 is -128 in Java. */
const signedByte = (value: number) => (value << 24) >> 24;

/** Where the map ids of pictures start, far from any a world's own maps use. */
const firstMap = 1 << 24;

/** The entity type of a thing that is an entity. */
const entityType = (tag: Host.Thing): string | undefined =>
  tag === "textDisplay"
    ? "minecraft:text_display"
    : tag === "blockDisplay"
    ? "minecraft:block_display"
    : tag === "itemDisplay"
    ? "minecraft:item_display"
    : tag === "interaction"
    ? "minecraft:interaction"
    : undefined;

const isVec3 = Schema.is(Minecraft.Vec3);
const isFacing = Schema.is(Minecraft.Facing);
const isTransform = Schema.is(Minecraft.Transform);
const isText = Schema.is(Minecraft.Text);
const isButtons = (value: unknown): value is ReadonlyArray<Minecraft.DialogButton> => Array.isArray(value);
const number = (value: unknown, otherwise: number): number => (Predicate.isNumber(value) ? value : otherwise);
const string = (value: unknown): string | undefined => (Predicate.isString(value) ? value : undefined);
const quaternion = (q: Minecraft.Quaternion) => Java.to([q.x, q.y, q.z, q.w], "float[]");
const text = (value: unknown): JComponent => textComponent(isText(value) ? value : []);

/** Sets the props in `changed` on a display or interaction; `all` are its props after the change. */
const configure = (entity: net.minestom.server.entity.Entity, all: Readonly<Record<string, unknown>>, changed: Readonly<Record<string, unknown>>) => {
  const meta = entity.getEntityMeta();
  meta.setNotifyAboutChanges(false);
  if (meta instanceof AbstractDisplayMeta) {
    if ("glide" in changed) meta.setPosRotInterpolationDuration(number(changed["glide"], 0));
    if ("transform" in changed) {
      const transform = isTransform(changed["transform"]) ? changed["transform"] : Minecraft.untransformed;
      meta.setTransformationInterpolationStartDelta(0);
      meta.setTransformationInterpolationDuration(number(all["interpolate"], 0));
      meta.setTranslation(new Vec(transform.translation.x, transform.translation.y, transform.translation.z));
      meta.setScale(new Vec(transform.scale.x, transform.scale.y, transform.scale.z));
      meta.setLeftRotation(quaternion(transform.leftRotation));
      meta.setRightRotation(quaternion(transform.rightRotation));
    }
    if ("billboard" in changed) meta.setBillboardRenderConstraints(BillboardConstraints.valueOf(String.toUpperCase(string(changed["billboard"]) ?? "fixed")));
    if ("brightness" in changed) {
      const brightness = changed["brightness"];
      if (Predicate.isObject(brightness) && "block" in brightness && "sky" in brightness) meta.setBrightness(number(brightness.block, 0), number(brightness.sky, 0));
      else meta.setBrightnessOverride(-1);
    }
    if ("viewRange" in changed) meta.setViewRange(number(changed["viewRange"], 1));
    if ("glow" in changed) {
      const glow = changed["glow"];
      meta.setGlowColorOverride(number(glow, -1));
      entity.setGlowing(glow !== undefined);
    }
  }
  if (meta instanceof TextDisplayMeta) {
    if ("text" in changed) meta.setText(text(changed["text"]));
    if ("background" in changed) {
      const background = changed["background"];
      if (background === undefined) meta.setUseDefaultBackground(true);
      else {
        meta.setUseDefaultBackground(false);
        meta.setBackgroundColor(number(background, 0) | 0);
      }
    }
    if ("shadow" in changed) meta.setShadow(changed["shadow"] === true);
    if ("lineWidth" in changed) meta.setLineWidth(number(changed["lineWidth"], 200));
    if ("seeThrough" in changed) meta.setSeeThrough(changed["seeThrough"] === true);
    if ("alignment" in changed) meta.setAlignment(Alignment.valueOf(String.toUpperCase(string(changed["alignment"]) ?? "center")));
    if ("opacity" in changed) {
      const opacity = Math.round(number(changed["opacity"], 1) * 255);
      meta.setTextOpacity(opacity > 127 ? opacity - 256 : opacity);
    }
  }
  if (meta instanceof BlockDisplayMeta && "block" in changed) {
    const block = Block.fromState(string(changed["block"]) ?? "minecraft:air");
    if (block !== null) meta.setBlockState(block);
  }
  if (meta instanceof ItemDisplayMeta && "item" in changed) {
    const material = Material.fromKey(string(changed["item"]) ?? "minecraft:air");
    if (material !== null) meta.setItemStack(ItemStack.of(material));
  }
  if (meta instanceof InteractionMeta && "size" in changed) {
    const size = changed["size"];
    meta.setResponse(true);
    meta.setWidth(Predicate.isObject(size) && "width" in size ? number(size.width, 1) : 1);
    meta.setHeight(Predicate.isObject(size) && "height" in size ? number(size.height, 1) : 1);
  }
  meta.setNotifyAboutChanges(true);
};

const positionOf = (props: Readonly<Record<string, unknown>>) => {
  const at = isVec3(props["position"]) ? props["position"] : { x: 0, y: 0, z: 0 };
  const facing = isFacing(props["facing"]) ? props["facing"] : { yaw: 0, pitch: 0 };
  return new Pos(at.x, at.y, at.z, facing.yaw, facing.pitch);
};

const bossBarColor = (value: unknown) => BossBarColor.NAMES.value(string(value) ?? "white") ?? BossBarColor.WHITE;
const bossBarOverlay = (value: unknown) => BossBarOverlay.NAMES.value(string(value) ?? "progress") ?? BossBarOverlay.PROGRESS;
const progress = (value: unknown) => Math.min(1, Math.max(0, number(value, 1)));

const dialog = (id: number, props: Readonly<Record<string, unknown>>) => {
  const buttons = isButtons(props["buttons"]) ? props["buttons"] : [];
  const button = (button: Minecraft.DialogButton) =>
    new DialogActionButton(
      textComponent(button.label),
      button.tooltip === undefined ? null : Component_.text(button.tooltip),
      button.width,
      button.action._tag === "Copy"
        ? new CopyToClipboard(button.action.text)
        : button.action._tag === "OpenUrl"
        ? new OpenUrl(button.action.url)
        : button.action._tag === "Event"
        ? new Custom(Key.key("minekube", `${clickKey}${button.id}`), null)
        : null,
    );
  const exit = Array.findFirst(buttons, (b) => b.exit);
  const metadata = new DialogMetadata(
    Component_.text(string(props["title"]) ?? ""),
    null,
    props["closable"] !== false,
    false,
    DialogAfterAction.NONE,
    JavaList.of(new DialogBodyPlainMessage(text(props["text"]), number(props["width"], 200))),
    JavaList.of(),
  );
  const actions = Array.filter(buttons, (b) => !b.exit);
  // Minecraft refuses a multi-action dialog without actions, and drops the connection over it: a dialog with no
  // buttons but its exit is a notice, its one button the exit.
  if (!Array.isArrayNonEmpty(actions)) return new Notice(metadata, exit._tag === "Some" ? button(exit.value) : Notice.DEFAULT_ACTION);
  return new MultiAction(metadata, JavaList.of(...Array.map(actions, button)), exit._tag === "Some" ? button(exit.value) : null, number(props["columns"], 2));
};

/**
 * The surface a scene view renders on: the scene's host, its things applied to Minestom, and the events that come back
 * from them, for as long as the Scope is open. When it closes, everything the view showed goes away. `mount` renders on
 * it; a host that shows the scene with other vocabularies (`world/minestom.ts`) composes it.
 */
export const surface: Effect.Effect<{ readonly renderer: Renderer.Host<Host.Node>; readonly container: Host.Node }, never, MinestomServer | Scope.Scope> =
  Effect.gen(function* () {
    const { process } = yield* MinestomServer;
    const live = new Map<number, Live>();
    /** Entity ids of interactions, to the things they are. */
    const things = new Map<number, number>();

    const online = (id: string | undefined): JPlayer | undefined => {
      if (id === undefined) return undefined;
      return process.connection().getOnlinePlayerByUuid(UUID.fromString(id)) ?? undefined;
    };
    /** The players who see something in `scope`. */
    const audience = (scope: Host.Scope): ReadonlyArray<JPlayer> => {
      if (scope.viewer !== undefined) return Array.fromNullishOr(online(scope.viewer));
      if (scope.world !== undefined) {
        return Array.filter(Array.fromIterable(process.connection().getOnlinePlayers()), (player) => player.getInstance() === scope.world);
      }
      return Array.fromIterable(process.connection().getOnlinePlayers());
    };
    const scale = Attribute.fromKey("minecraft:scale");
    for (const instance of Array.fromIterable(process.instance().getInstances())) {
      for (const entity of Array.fromIterable(instance.getEntities())) if (entity.getTag(spawned) === true) entity.remove();
    }

    const show = (thing: Live, id: number) => {
      const players = audience(thing.scope);
      const { props } = thing;
      switch (thing.tag) {
        case "actionBar":
          for (const player of players) player.sendActionBar(text(props["text"]));
          return;
        case "title": {
          const times = props["times"];
          const [fadeIn, stay, fadeOut] = Predicate.isObject(times) && "fadeIn" in times && "stay" in times && "fadeOut" in times
            ? [number(times.fadeIn, 10), number(times.stay, 70), number(times.fadeOut, 20)]
            : [10, 70, 20];
          const title = Title.title(text(props["text"]), Component_.text(string(props["subtitle"]) ?? ""), fadeIn, stay, fadeOut);
          for (const player of players) player.showTitle(title);
          return;
        }
        case "dialog": {
          const shown = dialog(id, props);
          for (const player of players) player.showDialog(shown);
          return;
        }
        case "viewer":
          for (const player of players) if (scale !== null) player.getAttribute(scale).setBaseValue(number(props["scale"], 1));
          return;
        case "tabList":
          for (const player of players) player.sendPlayerListHeaderAndFooter(text(props["header"]), text(props["footer"]));
          return;
        case "listEntry": {
          const player = online(string(props["player"]));
          if (player === undefined) return;
          player.setDisplayName(text(props["text"]));
          player.setListOrder(number(props["order"], 0));
          return;
        }
        default:
          return;
      }
    };

    let nextMap = firstMap;
    /** A picture's frames in `world` and the maps they show, as `props` say; none for an image that can't be read. */
    const picture = (world: Instance, props: Readonly<Record<string, unknown>>, viewer: boolean) => {
      const size = props["size"];
      const columns = Math.max(1, Math.round(Predicate.isObject(size) && "columns" in size ? number(size.columns, 1) : 1));
      const rows = Math.max(1, Math.round(Predicate.isObject(size) && "rows" in size ? number(size.rows, 1) : 1));
      const tiles = tilesOf(string(props["image"]) ?? "", columns, rows) ?? [];
      const at = isVec3(props["position"]) ? props["position"] : { x: 0, y: 0, z: 0 };
      const { direction, right } = sideOf(isFacing(props["facing"]) ? props["facing"].yaw : 0);
      const frameType = EntityType.fromKey("minecraft:glow_item_frame");
      const filledMap = Material.fromKey("minecraft:filled_map");
      if (frameType === null || filledMap === null) return { frames: [], maps: [] };
      const placed = Array.map(tiles, (tile, index) => {
        const column = index % columns;
        const row = Math.floor(index / columns);
        const id = nextMap++;
        const offset = column - columns / 2 + 0.5;
        const frame = new Entity(frameType);
        frame.setNoGravity(true);
        frame.setTag(spawned, true);
        const meta = frame.getEntityMeta();
        if (meta instanceof ItemFrameMeta) {
          meta.setNotifyAboutChanges(false);
          meta.setDirection(direction);
          meta.setInvisible(true);
          meta.setItem(ItemStack.builder(filledMap).set(DataComponents.MAP_ID, id).build());
          meta.setNotifyAboutChanges(true);
        }
        if (viewer) frame.setAutoViewable(false);
        // A frame hangs on the back face of its block: the block half a block toward the viewer from the picture's
        // plane, so the picture sits on the block face nearest `position`.
        const block = new Pos(
          Math.floor(at.x + right.x * offset - right.z * 0.5),
          Math.floor(at.y + rows / 2 - row - 0.5),
          Math.floor(at.z + right.z * offset + right.x * 0.5),
        );
        void frame.setInstance(world, block);
        const pixels = Java.to(Array.map(Array.fromIterable(tile), (index) => signedByte(index)), "byte[]");
        const map = new MapDataPacket(id, 0, true, false, JavaList.of(), new ColorContent(signedByte(mapSize), signedByte(mapSize), 0, 0, pixels));
        return { frame, map };
      });
      return { frames: Array.map(placed, ({ frame }) => frame), maps: Array.map(placed, ({ map }) => map) };
    };

    const spawn = (op: Extract<Host.Op, { _tag: "Spawn" }>) => {
      const props = { ...op.props };
      if (op.tag === "picture") {
        const world = op.scope.world;
        if (!(world instanceof InstanceClass)) return;
        const { frames, maps } = picture(world, props, op.scope.viewer !== undefined);
        const players = audience(op.scope);
        for (const frame of frames) for (const player of players) if (op.scope.viewer !== undefined) frame.addViewer(player);
        for (const map of maps) for (const player of players) player.sendPacket(map);
        live.set(op.id, { tag: op.tag, scope: op.scope, props, frames, maps });
        return;
      }
      const key = entityType(op.tag);
      if (key !== undefined) {
        const type = EntityType.fromKey(key);
        const world = op.scope.world;
        if (type === null || !(world instanceof InstanceClass)) return;
        const entity = new Entity(type);
        entity.setNoGravity(true);
        entity.setTag(spawned, true);
        configure(entity, props, props);
        if (op.scope.viewer !== undefined) entity.setAutoViewable(false);
        void entity.setInstance(world, positionOf(props));
        const viewer = online(op.scope.viewer);
        if (viewer !== undefined) entity.addViewer(viewer);
        if (op.tag === "interaction") things.set(entity.getEntityId(), op.id);
        live.set(op.id, { tag: op.tag, scope: op.scope, props, entity });
        return;
      }
      if (op.tag === "bossBar") {
        const bar = BossBar.bossBar(text(props["text"]), progress(props["progress"]), bossBarColor(props["color"]), bossBarOverlay(props["overlay"]));
        for (const player of audience(op.scope)) player.showBossBar(bar);
        live.set(op.id, { tag: op.tag, scope: op.scope, props, bar });
        return;
      }
      const thing: Live = { tag: op.tag, scope: op.scope, props };
      live.set(op.id, thing);
      show(thing, op.id);
    };

    const update = (op: Extract<Host.Op, { _tag: "Update" }>) => {
      const thing = live.get(op.id);
      if (thing === undefined) return;
      thing.props = { ...thing.props, ...op.props };
      for (const key of Record.keys(op.props)) if (op.props[key] === undefined) delete thing.props[key];
      if (thing.tag === "picture") {
        despawn(op.id);
        spawn({ _tag: "Spawn", id: op.id, tag: thing.tag, scope: thing.scope, props: thing.props });
        return;
      }
      if (thing.entity !== undefined) {
        configure(thing.entity, thing.props, op.props);
        if ("position" in op.props || "facing" in op.props) void thing.entity.teleport(positionOf(thing.props));
        return;
      }
      if (thing.bar !== undefined) {
        if ("text" in op.props) thing.bar.name(text(thing.props["text"]));
        if ("progress" in op.props) thing.bar.progress(progress(thing.props["progress"]));
        if ("color" in op.props) thing.bar.color(bossBarColor(thing.props["color"]));
        if ("overlay" in op.props) thing.bar.overlay(bossBarOverlay(thing.props["overlay"]));
        return;
      }
      show(thing, op.id);
    };

    const despawn = (id: number) => {
      const thing = live.get(id);
      if (thing === undefined) return;
      live.delete(id);
      if (thing.entity !== undefined) {
        things.delete(thing.entity.getEntityId());
        thing.entity.remove();
      }
      for (const frame of thing.frames ?? []) frame.remove();
      const players = audience(thing.scope);
      if (thing.bar !== undefined) for (const player of players) player.hideBossBar(thing.bar);
      if (thing.tag === "actionBar") for (const player of players) player.sendActionBar(Component_.empty());
      if (thing.tag === "dialog") for (const player of players) player.closeDialog();
      if (thing.tag === "viewer" && scale !== null) for (const player of players) player.getAttribute(scale).setBaseValue(1);
      if (thing.tag === "tabList") for (const player of players) player.sendPlayerListHeaderAndFooter(Component_.empty(), Component_.empty());
      if (thing.tag === "listEntry") {
        const player = online(string(thing.props["player"]));
        player?.setDisplayName(null);
        player?.setListOrder(0);
      }
    };

    // What a commit changes is applied in a task of its own, after the render's, with what later commits changed by
    // then: a first render spawns every thing, and on a cold server Minestom's entity classes load as the first ones
    // are made, as long again as the render.
    const pending = yield* Queue.unbounded<ReadonlyArray<Host.Op>>();
    const scene = Host.make((ops) => void Queue.offerUnsafe(pending, ops));
    yield* Effect.forkScoped(Effect.forever(Effect.gen(function* () {
      const first = yield* Queue.take(pending);
      yield* nextTask;
      for (const ops of [first, ...yield* Queue.clear(pending)]) {
        for (const op of ops) {
          if (op._tag === "Spawn") spawn(op);
          else if (op._tag === "Update") update(op);
          else despawn(op.id);
        }
      }
    })));

    const id = (player: JPlayer) => fromJava("java.util.UUID", player.getUuid());
    yield* Minestom.on("net.minestom.server.event.player.PlayerEntityInteractEvent", (event) =>
      Effect.sync(() => {
        const thing = things.get(event.getTarget().getEntityId());
        if (thing !== undefined) scene.fire(thing, "click", { player: id(event.getPlayer()), hand: event.getHand() === PlayerHand.OFF ? "off" : "main", attack: false });
      }));
    yield* Minestom.on("net.minestom.server.event.entity.EntityAttackEvent", (event) =>
      Effect.sync(() => {
        const attacker = event.getEntity();
        const thing = things.get(event.getTarget().getEntityId());
        if (thing !== undefined && attacker instanceof Player) scene.fire(thing, "click", { player: id(attacker), hand: "main", attack: true });
      }));
    yield* Minestom.on("net.minestom.server.event.player.PlayerCustomClickEvent", (event) =>
      Effect.sync(() => {
        const key = event.getKey();
        if (key.namespace() !== "minekube" || !String.startsWith(clickKey)(key.value())) return;
        scene.fire(Number(String.slice(key.value(), clickKey.length)), "click", { player: id(event.getPlayer()), values: {} });
      }));
    // A player who comes back sees again what is theirs and what is everyone's.
    yield* Minestom.on("net.minestom.server.event.player.PlayerSpawnEvent", (event) =>
      Effect.sync(() => {
        const player = event.getPlayer();
        const uuid = player.getUuid().toString();
        for (const [thingId, thing] of live) {
          const mine = thing.scope.viewer === uuid;
          const everyone = thing.scope.viewer === undefined && (thing.scope.world === undefined || thing.scope.world === player.getInstance());
          if (!mine && !everyone) continue;
          if (thing.entity !== undefined && mine) thing.entity.addViewer(player);
          else if (thing.tag === "picture") {
            if (mine) for (const frame of thing.frames ?? []) frame.addViewer(player);
            for (const map of thing.maps ?? []) player.sendPacket(map);
          } else if (thing.bar !== undefined) player.showBossBar(thing.bar);
          else if (thing.entity === undefined && thing.tag !== "title" && thing.tag !== "dialog") show(thing, thingId);
        }
      }));
    // The action bar fades after a few seconds; what the view keeps there stays.
    yield* Effect.forkScoped(
      Effect.sync(() => {
        for (const [thingId, thing] of live) if (thing.tag === "actionBar") show(thing, thingId);
      }).pipe(Effect.repeat(Schedule.spaced("1500 millis"))),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => Array.forEach(Array.fromIterable(live.keys()), despawn)));
    return { renderer: scene.host, container: scene.container };
  });

/**
 * Mounts `game`, a component of this vocabulary, as the bundle's game: like `Minestom.mount`, with its view shown in
 * the world. Runs until the revision stops; then everything the view shows goes away.
 */
export const mount: {
  <Props>(props: Props): <Events, R>(game: Component.Mountable<Props, Events, R>) => Effect.Effect<never, never, Mount.Requires<R> | MinestomServer | Scope.Scope>;
  <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer | Scope.Scope>;
} = dual(2, <Props, Events, R>(game: Component.Mountable<Props, Events, R>, props: Props): Effect.Effect<never, never, Mount.Requires<R> | MinestomServer | Scope.Scope> =>
  Effect.gen(function* () {
    const server = yield* MinestomServer;
    const { host } = server;
    const view = surface.pipe(Effect.provideService(MinestomServer, server));

    return yield* Mount.mount({
      define: component,
      view,
      component: game,
      props,
      host,
      recordings: host.getDataDirectory().resolve("recordings"),
      wireHost: "server",
    });
  }));
