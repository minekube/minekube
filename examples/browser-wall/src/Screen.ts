import { Jvm, Paper, PaperServer } from "@minekube/paper";
import { Array, Context, Deferred, Effect, Hash, Layer, type Scope } from "effect";
import { cornerOf, grid, height, pagePixelsPerTile, type Pixel, pixelOnWall, type Placement, rightOf, tileBlock, tileSize, toolbar, width } from "./BrowserWall.ts";
import { Arrays, Base64, BufferedImage, ByteArrayInputStream, Color, type IntArray, ImageIO } from "./jdk.ts";
import type { BufferedImage as Image } from "./jdk.ts";
import * as Lost from "./Lost.ts";
import * as Toolbar from "./Toolbar.ts";

// The wall on the server: glow item frames holding one map per tile, and a map renderer that draws each player's own
// tiles on their own canvas (`MapRenderer(true)`), sent to that player alone with `Player.sendMap`, only the tiles
// that changed. Frames wait for their turn on the server thread, a few milliseconds of each tick: per viewer only
// the newest waits, an older one is dropped. JS has only this thread, so decoding a PNG happens on it too.
const BlockFace = Java.type("org.bukkit.block.BlockFace");
const FluidCollisionMode = Java.type("org.bukkit.FluidCollisionMode");
const GlowItemFrame = Java.type("org.bukkit.entity.GlowItemFrame");
const ItemFrame = Java.type("org.bukkit.entity.ItemFrame");
const ItemStack = Java.type("org.bukkit.inventory.ItemStack");
const MapMeta = Java.type("org.bukkit.inventory.meta.MapMeta");
const MapRenderer = Java.type("org.bukkit.map.MapRenderer");
const Material = Java.type("org.bukkit.Material");
const NamespacedKey = Java.type("org.bukkit.NamespacedKey");
const PersistentDataType = Java.type("org.bukkit.persistence.PersistentDataType");

const tiles = grid.columns * grid.rows;
/** The first map of the page, below the toolbar's. */
const firstPageTile = toolbar.rows * grid.columns;
/**
 * Milliseconds of a tick spent on frames, after which the rest wait for the next tick. A frame of the 1024 by 576
 * page takes about 10 ms when one row of maps changed, such as the test page's button, and 15 to 30 ms when all
 * 144 did, such as on a scroll: decoding the PNG, comparing, scaling up and sending the maps that changed.
 */
const budgetPerTick = 8;
/** How far the wall stands from spawn, in blocks: far enough back to see all of it, as from a cinema's middle rows. */
const distance = 12;
/** How far a player can aim at the wall, in blocks: from spawn to its far corners and a little beyond. */
const reach = 32;

/** The tag that marks a frame of the wall, with its tile index. */
const tileKey = new NamespacedKey("browser_wall", "tile");

const tileOf = (entity: org.bukkit.entity.Entity): number | undefined => {
  if (!(entity instanceof ItemFrame)) return undefined;
  const index = entity.getPersistentDataContainer().get(tileKey, PersistentDataType.INTEGER);
  return typeof index === "number" ? index : undefined;
};

const mapOf = (frame: org.bukkit.entity.ItemFrame): org.bukkit.map.MapView | null => {
  const meta = frame.getItem().getItemMeta();
  return meta instanceof MapMeta ? meta.getMapView() : null;
};

/** Whether `entity` is a frame of the wall. */
export const isWallFrame = (entity: org.bukkit.entity.Entity): boolean => tileOf(entity) !== undefined;

/** The wall pixel `player` aims at on the wall at `placement`, unless something else is in the way. */
export const aim = (player: org.bukkit.entity.Player, placement: Placement): Pixel | undefined => {
  const eye = player.getEyeLocation();
  const hit = player.getWorld().rayTrace(eye, eye.getDirection(), reach, FluidCollisionMode.NEVER, true, 0, isWallFrame);
  const position = hit?.getHitEntity() === null ? null : hit?.getHitPosition();
  if (position === null || position === undefined) return undefined;
  return pixelOnWall(placement.facing, cornerOf(placement.facing, placement.topLeft), {
    x: position.getX(),
    y: position.getY(),
    z: position.getZ(),
  });
};

/** One viewer's tiles: what each shows, its pixels to compare the next frame with, and what their canvas has. */
interface Viewer {
  readonly images: (Image | undefined)[];
  readonly pixels: (IntArray | undefined)[];
  readonly drawn: (Image | undefined)[];
}

const solid = (rgb: number): Image => {
  const image = new BufferedImage(tileSize, tileSize, BufferedImage.TYPE_INT_RGB);
  const graphics = image.createGraphics();
  graphics.setColor(new Color(rgb));
  graphics.fillRect(0, 0, tileSize, tileSize);
  graphics.dispose();
  return image;
};

/** A colour of the viewer's own, a little lighter on every tile, while their page opens. */
const testColours = (id: string): ReadonlyArray<Image> => {
  const hue = (Hash.string(id) >>> 0) / 0xffffffff;
  return Array.makeBy(tiles, (index) => solid(Color.HSBtoRGB(hue, 0.6, 0.45 + (0.4 * index) / tiles)));
};

export class Screen extends Context.Service<Screen, {
  /** Puts up the wall next to the world's spawn, reusing the frames and maps already there. */
  readonly build: Effect.Effect<Placement>;
  /** Shows `player` their test colours until the Scope closes, then forgets their tiles. */
  readonly attach: (player: org.bukkit.entity.Player) => Effect.Effect<void, never, Scope.Scope>;
  /** Draws a PNG frame of the page for `player`: done once it is on their wall, or replaced by a newer one. */
  readonly draw: (player: org.bukkit.entity.Player, png: string) => Effect.Effect<void>;
  /** Draws `player`'s toolbar as `state` says. */
  readonly toolbar: (player: org.bukkit.entity.Player, state: Toolbar.State) => Effect.Effect<void>;
  /** Shows `player` that their page is gone, and why. */
  readonly lost: (player: org.bukkit.entity.Player, reason: string) => Effect.Effect<void>;
}>()("@minekube/example-browser-wall/Screen") {
  static readonly layer = Layer.effect(Screen, Effect.gen(function* () {
    const { server, plugin } = yield* PaperServer;
    const viewers = new Map<string, Viewer>();
    const views: org.bukkit.map.MapView[] = [];
    const tileOfView = new Map<number, number>();

    const renderer: org.bukkit.map.MapRenderer = new (Java.extend(MapRenderer, {
      render: (view: org.bukkit.map.MapView, canvas: org.bukkit.map.MapCanvas, player: org.bukkit.entity.Player) => {
        const index = tileOfView.get(view.getId());
        const viewer = viewers.get(player.getUniqueId().toString());
        if (index === undefined || viewer === undefined) return;
        const image = viewer.images[index];
        if (image === undefined || viewer.drawn[index] === image) return;
        canvas.drawImage(0, 0, image);
        viewer.drawn[index] = image;
      },
    }))(true);
    const tickets = new Map<string, org.bukkit.Chunk>();
    // The renderer is this revision's JS: the next revision adds its own, and its own chunk tickets.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Array.forEach(views, (view) => view.removeRenderer(renderer));
        tickets.forEach((chunk) => chunk.removePluginChunkTicket(plugin));
      })
    );

    const send = (player: org.bukkit.entity.Player, indices: Iterable<number>) => {
      if (!player.isOnline()) return;
      for (const index of indices) {
        const view = views[index];
        if (view !== undefined) player.sendMap(view);
      }
    };
    const show = (player: org.bukkit.entity.Player, images: ReadonlyArray<Image>) => {
      viewers.set(player.getUniqueId().toString(), { images: [...images], pixels: [], drawn: [] });
      send(player, images.keys());
    };

    const build = Effect.sync(() => {
      const world = server.getWorlds().get(0);
      const spawn = world.getSpawnLocation();
      const placement: Placement = {
        facing: "SOUTH",
        topLeft: { x: spawn.getBlockX() - Math.floor(grid.columns / 2), y: spawn.getBlockY() + grid.rows, z: spawn.getBlockZ() - distance },
      };
      const facing = BlockFace.valueOf(placement.facing);
      const right = rightOf[placement.facing];
      // The wall's chunks stay loaded while the game runs, so its frames are there to find and to draw on.
      for (let index = 0; index < tiles; index++) {
        const at = tileBlock(placement.facing, placement.topLeft, index);
        tickets.set(`${at.x >> 4},${at.z >> 4}`, world.getChunkAt(at.x >> 4, at.z >> 4));
      }
      for (const chunk of tickets.values()) chunk.addPluginChunkTicket(plugin);
      // The frames an earlier wall left around spawn: one glow frame per tile in its place stays, the others go and
      // leave their maps to the new frames.
      const kept = new Map<number, org.bukkit.entity.ItemFrame>();
      const spare: org.bukkit.map.MapView[] = [];
      // `Chunk.getEntities` waits for the chunk's entities, which load after its blocks.
      const around = spawn.getChunk();
      const nearby = Array.flatMap([-1, 0, 1], (dx) =>
        Array.flatMap([-1, 0, 1], (dz) => Java.from(world.getChunkAt(around.getX() + dx, around.getZ() + dz).getEntities()))
      );
      for (const entity of nearby) {
        const index = tileOf(entity);
        if (index === undefined || !(entity instanceof ItemFrame)) continue;
        const at = tileBlock(placement.facing, placement.topLeft, index);
        const block = entity.getLocation().getBlock();
        const view = mapOf(entity);
        const inPlace = index < tiles && block.getX() === at.x && block.getY() === at.y && block.getZ() === at.z;
        if (inPlace && entity instanceof GlowItemFrame && view !== null && !kept.has(index)) {
          kept.set(index, entity);
          continue;
        }
        if (view !== null) spare.push(view);
        entity.remove();
      }
      // Black behind the maps and one block around them, framing the screen as in a cinema.
      for (let column = -1; column <= grid.columns; column++) {
        for (let row = -1; row <= grid.rows; row++) {
          const x = placement.topLeft.x + right.x * column;
          const z = placement.topLeft.z + right.z * column;
          world.getBlockAt(x, placement.topLeft.y - row, z).getRelative(facing.getOppositeFace()).setType(Material.BLACK_CONCRETE);
        }
      }
      for (let index = 0; index < tiles; index++) {
        const at = tileBlock(placement.facing, placement.topLeft, index);
        const block = world.getBlockAt(at.x, at.y, at.z);
        const existing = kept.get(index);
        let view = existing === undefined ? null : mapOf(existing);
        if (view === null) {
          if (!block.isEmpty()) block.setType(Material.AIR);
          const shown = spare.pop() ?? server.createMap(world);
          const item = new ItemStack(Material.FILLED_MAP);
          const itemMeta = item.getItemMeta();
          if (itemMeta instanceof MapMeta) itemMeta.setMapView(shown);
          item.setItemMeta(itemMeta);
          // A map in a glow frame is drawn at full brightness, by night too.
          world.spawn(block.getLocation().add(0.5, 0.5, 0.5), GlowItemFrame.class, (frame: org.bukkit.entity.GlowItemFrame) => {
            frame.setFacingDirection(facing, true);
            frame.setItem(item, false);
            frame.setFixed(true);
            frame.setVisible(false);
            frame.setInvulnerable(true);
            frame.getPersistentDataContainer().set(tileKey, PersistentDataType.INTEGER, index);
          });
          view = shown;
        }
        for (const other of Java.from(view.getRenderers())) view.removeRenderer(other);
        view.setTrackingPosition(false);
        view.setUnlimitedTracking(false);
        view.setLocked(true);
        view.addRenderer(renderer);
        views[index] = view;
        tileOfView.set(view.getId(), index);
      }
      return placement;
    });

    // The newest frame per viewer, waiting for its turn.
    const pending = new Map<string, { readonly player: org.bukkit.entity.Player; readonly png: string; readonly done: Deferred.Deferred<void> }>();

    /**
     * The frame as RGB pixels the size of the page: PNG decoding gives byte-per-channel images, whose pixels Java
     * reads one by one, while an RGB image copies them in blocks. A page that draws another size sits at the top left.
     */
    const decode = (png: string) =>
      Jvm.attempt(ImageIO, (io) => io.read(new ByteArrayInputStream(Base64.getDecoder().decode(png)))).pipe(
        Effect.map((decoded) => {
          if (decoded === null) return null;
          const image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
          const graphics = image.createGraphics();
          graphics.drawImage(decoded, 0, 0, null);
          graphics.dispose();
          return image;
        }),
        Effect.orElseSucceed(() => null),
      );

    /** Puts `tile` on map `index` of `viewer`'s wall unless it shows that already, by `pixels`; whether it changed. */
    const update = (viewer: Viewer, index: number, pixels: IntArray, tile: () => Image) => {
      const before = viewer.pixels[index];
      if (before !== undefined && Arrays.equals(before, pixels)) return false;
      viewer.images[index] = tile();
      viewer.pixels[index] = pixels;
      return true;
    };

    const drawNow = (player: org.bukkit.entity.Player, png: string) =>
      Effect.gen(function* () {
        const viewer = viewers.get(player.getUniqueId().toString());
        if (viewer === undefined) return;
        const image = yield* decode(png);
        if (image === null) return;
        const changed: number[] = [];
        for (let index = firstPageTile; index < tiles; index++) {
          const x = (index % grid.columns) * pagePixelsPerTile;
          const y = Math.floor(index / grid.columns - toolbar.rows) * pagePixelsPerTile;
          const part = image.getSubimage(x, y, pagePixelsPerTile, pagePixelsPerTile);
          const pixels = part.getRGB(0, 0, pagePixelsPerTile, pagePixelsPerTile, null, 0, pagePixelsPerTile);
          // Only a map that changed is scaled up, each page pixel to a square of map pixels.
          const changes = update(viewer, index, pixels, () => {
            const tile = new BufferedImage(tileSize, tileSize, BufferedImage.TYPE_INT_RGB);
            const graphics = tile.createGraphics();
            graphics.drawImage(part, 0, 0, tileSize, tileSize, null);
            graphics.dispose();
            return tile;
          });
          if (changes) changed.push(index);
        }
        send(player, changed);
      });

    yield* Effect.gen(function* () {
      yield* Effect.sleep("50 millis");
      const started = performance.now();
      for (const [id, job] of pending) {
        if (performance.now() - started >= budgetPerTick) break;
        pending.delete(id);
        yield* drawNow(job.player, job.png);
        yield* Deferred.succeed(job.done, undefined);
      }
    }).pipe(Effect.forever, Effect.forkScoped);

    const forget = (id: string) =>
      Effect.gen(function* () {
        viewers.delete(id);
        const job = pending.get(id);
        pending.delete(id);
        if (job !== undefined) yield* Deferred.succeed(job.done, undefined);
      });
    // The frames are the wall's: no attack, rotation or break takes them down, in any game mode.
    const protect = (event: org.bukkit.event.Cancellable, entity: org.bukkit.entity.Entity) =>
      Effect.sync(() => {
        if (isWallFrame(entity)) event.setCancelled(true);
      });
    yield* Paper.on("io.papermc.paper.event.player.PrePlayerAttackEntityEvent", (event) => protect(event, event.getAttacked()));
    yield* Paper.on("org.bukkit.event.player.PlayerInteractEntityEvent", (event) => protect(event, event.getRightClicked()));
    yield* Paper.on("org.bukkit.event.hanging.HangingBreakEvent", (event) => protect(event, event.getEntity()));
    // A player who leaves takes their tiles along, whatever their page did.
    yield* Paper.on("org.bukkit.event.player.PlayerQuitEvent", (event) => forget(event.getPlayer().getUniqueId().toString()));

    return Screen.of({
      build,
      attach: (player) =>
        Effect.acquireRelease(
          Effect.sync(() => show(player, testColours(player.getUniqueId().toString()))),
          () => forget(player.getUniqueId().toString()),
        ),
      draw: (player, png) =>
        Effect.gen(function* () {
          const id = player.getUniqueId().toString();
          const done = yield* Deferred.make<void>();
          const older = pending.get(id);
          pending.delete(id);
          if (older !== undefined) yield* Deferred.succeed(older.done, undefined);
          pending.set(id, { player, png, done });
          yield* Deferred.await(done);
        }),
      toolbar: (player, state) =>
        Effect.sync(() => {
          const viewer = viewers.get(player.getUniqueId().toString());
          if (viewer === undefined) return;
          const image = Toolbar.draw(state);
          const changed = Array.filter(Array.range(0, firstPageTile - 1), (index) => {
            const tile = image.getSubimage((index % grid.columns) * tileSize, Math.floor(index / grid.columns) * tileSize, tileSize, tileSize);
            return update(viewer, index, tile.getRGB(0, 0, tileSize, tileSize, null, 0, tileSize), () => tile);
          });
          send(player, changed);
        }),
      lost: (player, reason) =>
        Effect.sync(() => {
          const image = Lost.draw(reason);
          show(player, Array.makeBy(tiles, (index) =>
            image.getSubimage((index % grid.columns) * tileSize, Math.floor(index / grid.columns) * tileSize, tileSize, tileSize)));
        }),
    });
  }));
}
