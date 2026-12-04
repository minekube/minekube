package com.minekube.games.demo

import org.bukkit.Material
import org.bukkit.World
import org.bukkit.block.BlockFace
import org.bukkit.block.BlockSupport
import org.bukkit.entity.Hanging
import org.bukkit.entity.ItemFrame
import org.bukkit.entity.Player
import org.bukkit.inventory.ItemStack
import org.bukkit.inventory.meta.MapMeta
import org.bukkit.map.MapCanvas
import org.bukkit.map.MapRenderer
import org.bukkit.map.MapView
import org.bukkit.plugin.Plugin
import org.bukkit.util.BoundingBox
import java.awt.image.BufferedImage
import java.util.UUID
import java.util.WeakHashMap

/** Operator-driven fixture. All placement, rendering, and viewer state stay on the Paper thread. */
internal class DisplayTestWall(private val plugin: Plugin) {
    private data class Wall(
        val at: BlockPosition,
        val world: World,
        val frames: List<ItemFrame>,
        val hasChunkTicket: Boolean,
    )

    private data class Tile(val map: MapView, val renderer: MapRenderer)

    private val tiles = mutableListOf<Tile>()
    private val viewerColors = mutableMapOf<UUID, Array<TestColor>>()
    private var wall: Wall? = null

    fun place(at: BlockPosition): Int {
        wall?.let {
            require(it.at == at && it.frames.all(ItemFrame::isValid)) { "Remove the existing test wall first" }
            return 0
        }

        val world = requireNotNull(plugin.server.getWorld(at.world)) { "Unknown test wall world" }
        val chunkX = at.x shr 4
        val chunkZ = at.z shr 4
        require(at.y in world.minHeight + 1 until world.maxHeight) { "Invalid test wall height" }
        require((at.x + 1) shr 4 == chunkX && (at.z - 1) shr 4 == chunkZ && world.isChunkLoaded(chunkX, chunkZ)) {
            "The test wall and its backing must fit in one loaded chunk"
        }
        val blocks = List(4) { tile -> world.getBlockAt(at.x + tile % 2, at.y - tile / 2, at.z) }
        require(blocks.all { it.isEmpty && it.getRelative(BlockFace.NORTH).blockData.isFaceSturdy(BlockFace.SOUTH, BlockSupport.FULL) }) {
            "Each frame needs an air block with solid backing directly north"
        }
        val occupied = world.getNearbyEntities(BoundingBox.of(blocks.first(), blocks.last())) { it is Hanging }
        require(occupied.isEmpty()) { "A hanging entity already occupies the test wall" }

        val hasTicket = world.addPluginChunkTicket(chunkX, chunkZ, plugin)
        val frames = mutableListOf<ItemFrame>()
        try {
            while (tiles.size < blocks.size) tiles += createTile(world, tiles.size)
            for ((tile, block) in blocks.withIndex()) {
                val map = tiles[tile].map
                map.setWorld(world)
                val item = ItemStack(Material.FILLED_MAP).apply {
                    editMeta(MapMeta::class.java) { it.mapView = map }
                }
                val frame = world.spawn(block.location.add(0.5, 0.5, 0.5), ItemFrame::class.java) {
                    it.setFacingDirection(BlockFace.SOUTH, true)
                    it.isFixed = true
                    it.isVisible = false
                    it.isPersistent = false
                    it.itemDropChance = 0f
                    it.setItem(item, false)
                }
                frames += frame
                require(frame.isValid) { "Paper could not place a test wall frame" }
            }
            wall = Wall(at, world, frames, hasTicket)
            return frames.size
        } finally {
            if (wall == null) {
                frames.forEach(ItemFrame::remove)
                if (hasTicket) world.removePluginChunkTicket(chunkX, chunkZ, plugin)
            }
        }
    }

    fun paint(player: Player, tile: Int?, colorName: String): Int {
        val current = requireNotNull(wall) { "Place the test wall first" }
        val targets = tile?.let(::listOf) ?: current.frames.indices.toList()
        require(current.world == player.world && targets.all {
            val frame = current.frames[it]
            frame.isValid && frame.isTrackedBy(player)
        }) { "The player must be tracking the requested test wall frames" }
        val color = TestColor.entries.first { it.wireName == colorName }
        val colors = viewerColors.getOrPut(player.uniqueId) {
            require(viewerColors.size < 2) { "The test wall supports two active viewers" }
            Array(tiles.size) { TestColor.BLANK }
        }
        var changed = 0
        for (index in targets) {
            if (colors[index] == color) continue
            colors[index] = color
            player.sendMap(tiles[index].map)
            changed++
        }
        return changed
    }

    fun forget(player: Player) {
        viewerColors.remove(player.uniqueId)
    }

    fun removeFrom(world: World) {
        if (wall?.world == world) remove()
    }

    fun remove(): Int {
        val current = wall ?: return 0
        wall = null
        viewerColors.clear()
        try {
            val existing = current.frames.filter(ItemFrame::isValid)
            existing.forEach(ItemFrame::remove)
            return existing.size
        } finally {
            if (current.hasChunkTicket) current.world.removePluginChunkTicket(current.at.x shr 4, current.at.z shr 4, plugin)
        }
    }

    fun stop() {
        remove()
        tiles.forEach { it.map.removeRenderer(it.renderer) }
        tiles.clear()
    }

    private fun createTile(world: World, index: Int): Tile {
        val map = plugin.server.createMap(world)
        map.renderers.forEach(map::removeRenderer)
        map.isTrackingPosition = false
        map.isLocked = true
        val renderer = object : MapRenderer(true) {
            private val lastColor = WeakHashMap<MapCanvas, TestColor>()

            override fun render(map: MapView, canvas: MapCanvas, player: Player) {
                val color = viewerColors[player.uniqueId]?.get(index) ?: TestColor.BLANK
                if (lastColor[canvas] == color) return
                canvas.drawImage(0, 0, color.image)
                lastColor[canvas] = color
            }
        }
        map.addRenderer(renderer)
        return Tile(map, renderer)
    }

    private enum class TestColor(val wireName: String, rgb: Int) {
        BLANK("blank", 0x303030),
        RED("red", 0xff3030),
        BLUE("blue", 0x3040ff),
        GREEN("green", 0x30dc30);

        val image = BufferedImage(128, 128, BufferedImage.TYPE_INT_RGB).apply {
            setRGB(0, 0, width, height, IntArray(width * height) { rgb }, 0, width)
        }
    }
}
