package com.minekube.games.demo

import com.google.gson.JsonElement

// Shared values and notifications produced by the bridge itself.
internal const val PLAYER = "^[a-zA-Z0-9_]{1,16}$"
internal const val ITEM = "^minecraft:[a-z0-9_]+$"
internal const val KEY = "^[a-zA-Z0-9_.-]{1,64}$"
internal const val RGB_MAX = 16_777_215.0
private const val LIMIT = 30_000_000.0
private const val INT_MAX = 2_147_483_647.0

@Target(AnnotationTarget.FIELD, AnnotationTarget.VALUE_PARAMETER)
internal annotation class Text(val max: Int = 256, val pattern: String = "")

@Target(AnnotationTarget.FIELD, AnnotationTarget.VALUE_PARAMETER)
internal annotation class Bounds(val min: Double, val max: Double)

@Target(AnnotationTarget.FIELD, AnnotationTarget.VALUE_PARAMETER)
internal annotation class Optional

@Target(AnnotationTarget.FIELD, AnnotationTarget.VALUE_PARAMETER)
internal annotation class ListLimit(val value: Int)

@Target(AnnotationTarget.CLASS)
internal annotation class EventTag(val value: String)

@JvmRecord
internal data class Position(
    @field:Text(max = 120) val world: String,
    @field:Bounds(-LIMIT, LIMIT) val x: Double,
    @field:Bounds(-LIMIT, LIMIT) val y: Double,
    @field:Bounds(-LIMIT, LIMIT) val z: Double,
    @field:Optional @field:Bounds(-360.0, 360.0) val yaw: Double?,
    @field:Optional @field:Bounds(-90.0, 90.0) val pitch: Double?,
)

@JvmRecord
internal data class BlockPosition(
    @field:Text(max = 120) val world: String,
    @field:Bounds(-LIMIT, LIMIT) val x: Int,
    @field:Bounds(-LIMIT, LIMIT) val y: Int,
    @field:Bounds(-LIMIT, LIMIT) val z: Int,
)

@JvmRecord
internal data class MenuEntry(
    @field:Bounds(0.0, 53.0) val slot: Int,
    @field:Text(pattern = ITEM) val item: String,
    @field:Text(max = 80) val label: String,
    @field:Text(pattern = KEY) val key: String,
)

internal sealed interface GameEvent

@EventTag("block.interacted")
internal data class BlockInteracted(
    @field:Text(max = 16, pattern = PLAYER) val player: String,
    val position: Position,
    val at: BlockPosition,
    @field:Text(pattern = ITEM) val block: String,
) : GameEvent

@EventTag("inventory.itemUsed")
internal data class ItemUsed(
    @field:Text(max = 16, pattern = PLAYER) val player: String,
    val spawn: BlockPosition,
    @field:Text(pattern = KEY) val key: String,
    @field:Text val value: String,
) : GameEvent

@EventTag("ui.menuSelected")
internal data class MenuSelected(
    @field:Text(max = 16, pattern = PLAYER) val player: String,
    val spawn: BlockPosition,
    @field:Text(pattern = KEY) val key: String,
    @field:Text val value: String,
    @field:Optional @field:Text(pattern = KEY) val selectionId: String?,
) : GameEvent

@EventTag("timer.elapsed")
internal data class TimerElapsed(@field:Text(pattern = KEY) val key: String, @field:Text val value: String) : GameEvent

@EventTag("entity.died")
internal data class EntityDied(
    val spawn: BlockPosition,
    @field:Text(pattern = KEY) val group: String,
    @field:Bounds(0.0, INT_MAX) val remaining: Int,
) : GameEvent

internal data class Capabilities(val actions: List<String>, val events: List<String>)
internal data class TargetStatus(@field:Text val minecraft: String, val spawn: BlockPosition, val players: List<String>, val capabilities: Capabilities)
internal data class ActionResult(@field:Bounds(0.0, INT_MAX) val affected: Int, val value: JsonElement? = null)
