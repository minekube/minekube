import { Array, Schema, String } from "effect";
import { cornerOf, Facing, type Pixel, type Placement, pointOnWall, rightOf } from "../src/BrowserWall.ts";

// The wall as a player's client sees it: the item frames with maps around the player, the maps' pixels as this
// client received them, and where to look to aim at a page pixel. Shared by the test bundles in this folder.
const DataComponents = Java.type("net.minecraft.core.component.DataComponents");
const EntityAnchor = Java.type("net.minecraft.commands.arguments.EntityAnchorArgument$Anchor");
const ItemFrame = Java.type("net.minecraft.world.entity.decoration.ItemFrame");
const Vec3 = Java.type("net.minecraft.world.phys.Vec3");

const decodeFacing = Schema.decodeUnknownOption(Facing);

export interface Wall {
  readonly placement: Placement;
  /** The maps row by row from the top left, as a viewer sees them. */
  readonly maps: ReadonlyArray<net.minecraft.world.level.saveddata.maps.MapId>;
}

/**
 * The wall within 32 blocks of the player (as far as the server lets a player aim at it: a player spawns up to 10 blocks
 * from the world's spawn, and the wall stands 12 behind it and 16 wide), once all its frames hold maps.
 */
export const find = (minecraft: net.minecraft.client.Minecraft, tiles: number): Wall | undefined => {
  const { player, level } = minecraft;
  if (player === null || level === null) return undefined;
  const frames = Array.flatMap(Java.from(level.getEntitiesOfClass(ItemFrame.class, player.getBoundingBox().inflate(32))), (frame) => {
    const map = frame.getItem().get(DataComponents.MAP_ID);
    return map === null ? [] : [{ frame, map, block: frame.blockPosition() }];
  });
  const first = frames[0];
  if (first === undefined || frames.length !== tiles) return undefined;
  const facing = decodeFacing(String.toUpperCase(first.frame.getDirection().getSerializedName()));
  if (facing._tag === "None") return undefined;
  const right = rightOf[facing.value];
  const along = (block: net.minecraft.core.BlockPos) => block.getX() * right.x + block.getZ() * right.z;
  const sorted = [...frames].sort((a, b) => b.block.getY() - a.block.getY() || along(a.block) - along(b.block));
  const topLeft = sorted[0]?.block ?? first.block;
  return {
    placement: { facing: facing.value, topLeft: { x: topLeft.getX(), y: topLeft.getY(), z: topLeft.getZ() } },
    maps: Array.map(sorted, ({ map }) => map),
  };
};

/** Each map's pixels as this client has them, hashed, or `none` before the server sent them. */
export const tiles = (minecraft: net.minecraft.client.Minecraft, wall: Wall): ReadonlyArray<string> =>
  Array.map(wall.maps, (id) => {
    const data = minecraft.level?.getMapData(id) ?? null;
    if (data === null) return "none";
    let hash = 0x811c9dc5;
    for (const color of data.colors) hash = Math.imul(hash ^ (color & 0xff), 0x01000193);
    return String.padStart((hash >>> 0).toString(16), 8, "0");
  });

/** Turns the player to look at `pixel` of the page on the wall. */
export const lookAt = (minecraft: net.minecraft.client.Minecraft, wall: Wall, pixel: Pixel) => {
  const { facing, topLeft } = wall.placement;
  // The maps lie on the frames' front, 1/16 block out from the block behind them.
  const point = pointOnWall(facing, cornerOf(facing, topLeft), pixel, -0.43);
  minecraft.player?.lookAt(EntityAnchor.EYES, new Vec3(point.x, point.y, point.z));
};
