package com.minekube.games.demo

import net.kyori.adventure.text.Component
import net.kyori.adventure.text.format.TextColor
import net.kyori.adventure.text.format.TextDecoration
import net.kyori.adventure.title.Title
import org.bukkit.Color
import org.bukkit.GameMode
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.NamespacedKey
import org.bukkit.Particle
import org.bukkit.Registry
import org.bukkit.World
import org.bukkit.attribute.Attribute
import org.bukkit.block.Container
import org.bukkit.entity.Entity
import org.bukkit.entity.Mob
import org.bukkit.entity.Player
import org.bukkit.entity.Zombie
import org.bukkit.event.Event
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.block.Action
import org.bukkit.event.entity.EntityDeathEvent
import org.bukkit.event.inventory.InventoryClickEvent
import org.bukkit.event.inventory.InventoryDragEvent
import org.bukkit.event.player.PlayerChangedWorldEvent
import org.bukkit.event.player.PlayerDropItemEvent
import org.bukkit.event.player.PlayerInteractEvent
import org.bukkit.event.player.PlayerQuitEvent
import org.bukkit.event.world.WorldUnloadEvent
import org.bukkit.inventory.EquipmentSlot
import org.bukkit.inventory.Inventory
import org.bukkit.inventory.InventoryHolder
import org.bukkit.inventory.ItemStack
import org.bukkit.persistence.PersistentDataType
import org.bukkit.plugin.java.JavaPlugin
import org.bukkit.scheduler.BukkitTask
import java.time.Duration
import java.util.Locale
import java.util.UUID

private const val GROUP_PREFIX = "minekube.games."
private const val MENU_REPLY_TIMEOUT_TICKS = 200L

/** Existing demo protocol, kept for the demo games and their recorded action plans. */
internal class LegacyDemoBindings(
    private val plugin: JavaPlugin,
    private val decide: (String, Map<String, Boolean>) -> LocalDecision,
    private val emit: (GameEvent) -> Boolean,
) : Listener {
    private val server = plugin.server
    private val itemKey = NamespacedKey(plugin, "key")
    private val itemValue = NamespacedKey(plugin, "value")
    private val timers = mutableMapOf<String, BukkitTask>()
    private val pendingDeaths = mutableMapOf<EntityGroup, BukkitTask>()
    private val displayWall = DisplayTestWall(plugin)

    private data class EntityGroup(val world: World, val tag: String)

    fun stop() {
        displayWall.stop()
        timers.values.forEach(BukkitTask::cancel)
        timers.clear()
        pendingDeaths.values.forEach(BukkitTask::cancel)
        pendingDeaths.clear()
    }

    fun status() = TargetStatus(
        server.minecraftVersion,
        server.worlds.first().spawnLocation.toBlockPosition(),
        server.onlinePlayers.map { it.name },
        GameContract.capabilities,
    )

    @EventHandler
    fun onDisplayViewerQuit(event: PlayerQuitEvent) = displayWall.forget(event.player)

    @EventHandler
    fun onDisplayViewerChangedWorld(event: PlayerChangedWorldEvent) = displayWall.forget(event.player)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onDisplayWorldUnload(event: WorldUnloadEvent) = displayWall.removeFrom(event.world)

    @EventHandler
    fun onDeath(event: EntityDeathEvent) {
        val entity = event.entity
        if (entity is Player) return
        for (tag in entity.scoreboardTags.filter { it.startsWith(GROUP_PREFIX) }) {
            val group = EntityGroup(entity.world, tag)
            // Count after the death tick so simultaneous deaths share one snapshot.
            pendingDeaths.getOrPut(group) {
                server.scheduler.runTask(plugin, Runnable {
                    pendingDeaths.remove(group)
                    val remaining = group.world.entities.count { it.isValid && !it.isDead && tag in it.scoreboardTags }
                    emit(EntityDied(group.world.spawnLocation.toBlockPosition(), tag.removePrefix(GROUP_PREFIX), remaining))
                })
            }
        }
    }

    @EventHandler
    fun onInteract(event: PlayerInteractEvent) {
        if (event.hand != EquipmentSlot.HAND ||
            (event.action != Action.RIGHT_CLICK_AIR && event.action != Action.RIGHT_CLICK_BLOCK)) return

        val player = event.player
        val binding = event.item.binding()
        if (binding != null) {
            if (decide("inventory.use", mapOf("boundItem" to true)).cancel) event.isCancelled = true
            emit(ItemUsed(player.name, player.spawn(), binding.key, binding.value))
            return
        }

        val block = event.clickedBlock ?: return
        if (event.useInteractedBlock() == Event.Result.DENY) return
        emit(BlockInteracted(player.name, player.location.toPosition(), block.location.toBlockPosition(), block.type.key.toString()))
    }

    @EventHandler(ignoreCancelled = true)
    fun onMenuClick(event: InventoryClickEvent) {
        val menu = event.view.topInventory.getHolder(false) as? GameMenu
        val decision = decide(
            "inventory.click",
            mapOf(
                "menu" to (menu != null),
                "boundItem" to (event.currentItem.binding() != null),
                "boundCursor" to (event.cursor.binding() != null),
            ),
        )
        if (decision.cancel) event.isCancelled = true
        if (menu == null) return
        val entry = menu.entries[event.rawSlot] ?: return
        val player = event.whoClicked as? Player ?: return
        if (menu.selectionId != null) return
        val selectionId = UUID.randomUUID().toString()
        val updateId = selectionId.takeUnless { decision.closeMenu }
        if (!emit(MenuSelected(player.name, player.spawn(), entry.key, menu.value, updateId))) return
        menu.selectionId = selectionId
        if (decision.closeMenu) {
            server.scheduler.runTask(plugin, Runnable {
                if (menu.selectionId == selectionId && player.openInventory.topInventory == menu.inventory) player.closeInventory()
            })
        } else {
            server.scheduler.runTaskLater(plugin, Runnable {
                if (menu.selectionId == selectionId) menu.selectionId = null
            }, MENU_REPLY_TIMEOUT_TICKS)
        }
    }

    @EventHandler(ignoreCancelled = true)
    fun onMenuDrag(event: InventoryDragEvent) {
        if (decide(
                "inventory.drag",
                mapOf(
                    "menu" to (event.view.topInventory.getHolder(false) is GameMenu),
                    "boundCursor" to (event.oldCursor.binding() != null),
                ),
            ).cancel
        ) {
            event.isCancelled = true
        }
    }

    @EventHandler(ignoreCancelled = true)
    fun onBoundItemDrop(event: PlayerDropItemEvent) {
        if (decide("inventory.drop", mapOf("boundItem" to (event.itemDrop.itemStack.binding() != null))).cancel) {
            event.isCancelled = true
        }
    }

    fun sendChat(@Optional @Text(max = 16, pattern = PLAYER) player: String?, @Text text: String): Int {
        val component = Component.text(text)
        val players = if (player == null) server.onlinePlayers else listOfNotNull(server.getPlayerExact(player))
        players.forEach { it.sendMessage(component) }
        return players.size
    }

    fun setBlock(at: BlockPosition, @Text(pattern = ITEM) block: String): Int {
        val location = location(at)
        val material = Material.matchMaterial(block)
        require(material != null && material.isBlock) { "Unknown block" }
        require(location.hasLoadedChunk()) { "Chunk is not loaded; join or move near the target first" }
        location.block.setType(material, false)
        return 1
    }

    fun teleport(@Text(max = 16, pattern = PLAYER) player: String, to: Position): Int {
        val target = server.getPlayerExact(player) ?: return 0
        val destination = location(to)
        require(destination.hasLoadedChunk()) { "Destination chunk is not loaded" }
        val current = target.location
        destination.yaw = to.yaw?.toFloat() ?: current.yaw
        destination.pitch = to.pitch?.toFloat() ?: current.pitch
        return affected(target.teleport(destination))
    }

    fun spawnDust(
        at: Position,
        @Bounds(0.0, RGB_MAX) color: Int,
        @Bounds(1.0, 100.0) count: Int,
        @Bounds(0.0, 2.0) spread: Double,
    ): Int {
        val location = location(at)
        val dust = Particle.DustOptions(Color.fromRGB(color), 1.4f)
        checkNotNull(location.world).spawnParticle(Particle.DUST, location, count, spread, spread, spread, 0.0, dust)
        return 1
    }

    fun showTitle(
        @Text(max = 16, pattern = PLAYER) player: String,
        @Text(max = 80) title: String,
        @Text(max = 120) subtitle: String,
        @Optional @Bounds(0.0, RGB_MAX) color: Int?,
    ): Int {
        val target = server.getPlayerExact(player) ?: return 0
        val heading = Component.text(title, TextColor.color(color ?: 0xffffff))
        val times = Title.Times.times(Duration.ZERO, Duration.ofMillis(1100), Duration.ofMillis(200))
        target.showTitle(Title.title(heading, Component.text(subtitle), times))
        return 1
    }

    fun setContainerSlot(
        at: BlockPosition,
        @Bounds(0.0, 53.0) slot: Int,
        @Text(pattern = ITEM) item: String,
        @Bounds(1.0, 64.0) amount: Int,
    ): Int {
        val location = location(at)
        require(location.hasLoadedChunk()) { "Invalid item or container slot" }
        val container = location.block.state as? Container
        val material = Material.matchMaterial(item)
        require(container != null && slot < container.inventory.size && material != null &&
            material.isItem && !material.isAir && amount <= material.maxStackSize
        ) { "Invalid item or container slot" }
        container.inventory.setItem(slot, ItemStack(material, amount))
        return 1
    }

    fun resetPlayer(
        @Text(max = 16, pattern = PLAYER) player: String,
        @Text(pattern = PLAYER_MODE) mode: String,
    ): Int {
        val target = livePlayer(player) ?: return 0
        target.closeInventory()
        target.gameMode = GameMode.valueOf(mode.uppercase(Locale.ROOT))
        target.inventory.clear()
        target.health = checkNotNull(target.getAttribute(Attribute.MAX_HEALTH)).value
        target.foodLevel = 20
        target.saturation = 5f
        target.fireTicks = 0
        target.fallDistance = 0f
        return 1
    }

    fun bindItem(
        @Text(max = 16, pattern = PLAYER) player: String,
        @Bounds(0.0, 8.0) slot: Int,
        @Text(pattern = ITEM) item: String,
        @Text(max = 80) label: String,
        @Text(pattern = KEY) key: String,
        @Text value: String,
    ): Int {
        val target = livePlayer(player) ?: return 0
        val stack = namedItem(item, label)
        stack.editMeta { meta ->
            val data = meta.persistentDataContainer
            data.set(itemKey, PersistentDataType.STRING, key)
            data.set(itemValue, PersistentDataType.STRING, value)
        }
        target.inventory.setItem(slot, stack)
        return 1
    }

    fun openMenu(
        @Text(max = 16, pattern = PLAYER) player: String,
        @Text(max = 80) title: String,
        @Bounds(1.0, 6.0) rows: Int,
        @Text value: String,
        @ListLimit(54) entries: List<MenuEntry>,
        @Optional @Text(pattern = KEY) selectionId: String?,
        @Optional guard: MenuOpenGuard?,
    ): Int {
        val target = livePlayer(player) ?: return 0
        if (guard != null && (guard.mode != target.mode() || guard.binding !in target.hotbarBindings())) return 0
        if (selectionId != null) {
            val menu = target.openInventory.topInventory.getHolder(false) as? GameMenu ?: return 0
            if (menu.selectionId != selectionId) return 0
            require(menu.title == title && menu.inventory.size == rows * 9) { "A menu update cannot change its title or size" }
            menu.render(value, entries)
            return 1
        }
        target.openInventory(GameMenu(title, rows, value, entries).inventory)
        return 1
    }

    fun scheduleTimer(@Text(pattern = KEY) key: String, @Text value: String, @Bounds(1.0, 1200.0) ticks: Int): Int {
        timers.remove(key)?.cancel()
        timers[key] = server.scheduler.runTaskLater(plugin, Runnable {
            timers.remove(key)
            emit(TimerElapsed(key, value))
        }, ticks.toLong())
        return 1
    }

    fun cancelTimer(@Text(pattern = KEY) key: String): Int = affected(timers.remove(key)?.also { it.cancel() } != null)

    fun spawnMob(
        at: Position,
        @Text(pattern = ITEM) type: String,
        @Text(pattern = KEY) group: String,
        @Optional daylightBurn: Boolean?,
    ): Int {
        val location = location(at)
        val entityType = NamespacedKey.fromString(type)?.let { Registry.ENTITY_TYPE.get(it) }
        val entityClass = entityType?.entityClass
        require(entityType != null && entityClass != null && Mob::class.java.isAssignableFrom(entityClass) &&
            entityType.isSpawnable && location.hasLoadedChunk()
        ) { "Invalid mob type or unloaded destination chunk" }
        val mob = checkNotNull(location.world).spawnEntity(location, entityType) as Mob
        mob.addScoreboardTag(GROUP_PREFIX + group)
        mob.removeWhenFarAway = false
        if (mob is Zombie && daylightBurn != null) mob.setShouldBurnInDay(daylightBurn)
        return 1
    }

    fun clearEntities(@Text(max = 120) world: String, @Text(pattern = KEY) group: String): Int {
        val target = requireNotNull(server.getWorld(world)) { "Unknown world" }
        val tag = GROUP_PREFIX + group
        pendingDeaths.remove(EntityGroup(target, tag))?.cancel()
        val entities = target.entities.filter { tag in it.scoreboardTags }
        entities.forEach(Entity::remove)
        return entities.size
    }

    fun placeDisplayTestWall(at: BlockPosition): Int = displayWall.place(at)

    fun paintDisplayTestWall(
        @Text(max = 16, pattern = PLAYER) player: String,
        @Text(pattern = "^(red|blue|green)$") color: String,
        @Optional @Bounds(0.0, 3.0) tile: Int?,
    ): Int {
        val viewer = livePlayer(player) ?: return 0
        return displayWall.paint(viewer, tile, color)
    }

    fun removeDisplayTestWall(): Int = displayWall.remove()

    companion object {
        val actions = listOf(
            demoAction("chat.send", LegacyDemoBindings::sendChat),
            demoAction("block.set", LegacyDemoBindings::setBlock),
            demoAction("player.teleport", LegacyDemoBindings::teleport),
            demoAction("particle.dust", LegacyDemoBindings::spawnDust),
            demoAction("ui.title", LegacyDemoBindings::showTitle),
            demoAction("container.setSlot", LegacyDemoBindings::setContainerSlot),
            demoAction("player.reset", LegacyDemoBindings::resetPlayer),
            demoAction("inventory.bindItem", LegacyDemoBindings::bindItem),
            demoAction("ui.menu", LegacyDemoBindings::openMenu),
            demoAction("timer.schedule", LegacyDemoBindings::scheduleTimer),
            demoAction("timer.cancel", LegacyDemoBindings::cancelTimer),
            demoAction("entity.spawn", LegacyDemoBindings::spawnMob),
            demoAction("entity.clear", LegacyDemoBindings::clearEntities),
            demoAction("display.testWallPlace", LegacyDemoBindings::placeDisplayTestWall),
            demoAction("display.testWallPaint", LegacyDemoBindings::paintDisplayTestWall),
            demoAction("display.testWallRemove", LegacyDemoBindings::removeDisplayTestWall),
        )
    }

    private fun livePlayer(name: String) = server.getPlayerExact(name)?.takeUnless { it.isDead }

    fun commandInvoked(player: Player, args: List<String>) =
        CommandInvoked(player.name, args, player.mode(), player.hotbarBindings(), player.hasPermission(GAME_ADMIN))

    private fun Player.mode() = gameMode.name.lowercase(Locale.ROOT)

    private fun Player.hotbarBindings() = (0..8).mapNotNull { slot -> inventory.getItem(slot).binding() }

    private fun ItemStack?.binding(): ItemBinding? {
        if (this == null || !hasItemMeta()) return null
        val data = itemMeta.persistentDataContainer
        val key = data.get(itemKey, PersistentDataType.STRING) ?: return null
        val value = data.get(itemValue, PersistentDataType.STRING) ?: return null
        return ItemBinding(key, value)
    }

    private fun namedItem(item: String, name: String): ItemStack {
        val material = Material.matchMaterial(item)
        require(material != null && material.isItem && !material.isAir) { "Invalid item" }
        return ItemStack(material).apply {
            editMeta { meta -> meta.displayName(Component.text(name).decoration(TextDecoration.ITALIC, false)) }
        }
    }

    private inner class GameMenu(val title: String, rows: Int, value: String, options: List<MenuEntry>) : InventoryHolder {
        private val backing = server.createInventory(this, rows * 9, Component.text(title))
        var value = value
            private set
        var entries: Map<Int, MenuEntry> = emptyMap()
            private set
        var selectionId: String? = null

        init {
            render(value, options)
        }

        fun render(value: String, options: List<MenuEntry>) {
            val bySlot = options.associateBy { it.slot }
            require(bySlot.size == options.size && bySlot.keys.all { it in 0 until backing.size }) {
                "Invalid or duplicate menu slot"
            }
            backing.contents = Array(backing.size) { slot ->
                bySlot[slot]?.let { namedItem(it.item, it.label) }
            }
            entries = bySlot
            this.value = value
            selectionId = null
        }

        override fun getInventory(): Inventory = backing
    }

    private fun location(point: BlockPosition) = location(point.world, point.x.toDouble(), point.y.toDouble(), point.z.toDouble())
    private fun location(point: Position) = location(point.world, point.x, point.y, point.z)

    private fun location(name: String, x: Double, y: Double, z: Double): Location {
        val world = server.getWorld(name)
        require(world != null && y >= world.minHeight && y < world.maxHeight) { "Invalid world or position" }
        return Location(world, x, y, z)
    }
}

private fun affected(changed: Boolean) = if (changed) 1 else 0
private fun Player.spawn() = world.spawnLocation.toBlockPosition()
private fun Location.hasLoadedChunk() = checkNotNull(world).isChunkLoaded(blockX shr 4, blockZ shr 4)
internal fun Location.toBlockPosition() = BlockPosition(checkNotNull(world).name, blockX, blockY, blockZ)
private fun Location.toPosition() = Position(
    checkNotNull(world).name, x, y, z, Location.normalizeYaw(yaw).toDouble(), Location.normalizePitch(pitch).toDouble(),
)
