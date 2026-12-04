package com.minekube.games.demo

import com.google.gson.JsonElement
import org.bukkit.Location
import org.bukkit.NamespacedKey
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.WorldCreator
import org.bukkit.WorldType
import org.bukkit.entity.Player
import java.util.UUID

private const val UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
private const val SAFE_INTEGER = 9_007_199_254_740_991L
private const val COORDINATE_LIMIT = 30_000_000.0

@JvmRecord
internal data class PlayerRef(@field:Text(max = 36, pattern = UUID_PATTERN) val uuid: String)

@JvmRecord
internal data class WorldRef(@field:Text(max = 36, pattern = UUID_PATTERN) val uuid: String)

@JvmRecord
internal data class NativeWorldCreator(
    @field:Text(max = 32, pattern = WORLD_NAME) val name: String,
    val type: WorldType,
    @field:Optional @field:Text(max = 2048) val generatorSettings: String?,
)

@JvmRecord
internal data class NativePosition(
    val world: WorldRef,
    @field:Bounds(-COORDINATE_LIMIT, COORDINATE_LIMIT) val x: Double,
    @field:Bounds(-COORDINATE_LIMIT, COORDINATE_LIMIT) val y: Double,
    @field:Bounds(-COORDINATE_LIMIT, COORDINATE_LIMIT) val z: Double,
    @field:Bounds(-180.0, 180.0) val yaw: Double,
    @field:Bounds(-90.0, 90.0) val pitch: Double,
)

internal object NativeWire {
    fun argument(type: Class<*>): WireValue? = when (type) {
        String::class.java -> WireValue.text()
        Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> WireValue.boolean
        Byte::class.javaPrimitiveType, Byte::class.javaObjectType -> WireValue.number(true, Byte.MIN_VALUE, Byte.MAX_VALUE)
        Short::class.javaPrimitiveType, Short::class.javaObjectType -> WireValue.number(true, Short.MIN_VALUE, Short.MAX_VALUE)
        Int::class.javaPrimitiveType, Int::class.javaObjectType -> WireValue.of(type)
        Long::class.javaPrimitiveType, Long::class.javaObjectType -> WireValue.number(true, -SAFE_INTEGER, SAFE_INTEGER)
        Float::class.javaPrimitiveType, Float::class.javaObjectType -> WireValue.number(false, -Float.MAX_VALUE, Float.MAX_VALUE)
        Double::class.javaPrimitiveType, Double::class.javaObjectType -> WireValue.number(false, -Double.MAX_VALUE, Double.MAX_VALUE)
        Location::class.java -> WireValue.of(NativePosition::class.java)
        World::class.java -> WireValue.of(WorldRef::class.java)
        WorldCreator::class.java -> WireValue.of(NativeWorldCreator::class.java)
        else -> if (type.isEnum) {
            val names = type.declaredFields.filter { it.isEnumConstant }.map { it.name }
            WireValue(mapOf("type" to "string", "enum" to names)) { it.isString() && it.asString in names }
        } else null
    }

    fun projection(type: Class<*>): WireValue? = when {
        Player::class.java.isAssignableFrom(type) -> WireValue.of(PlayerRef::class.java)
        World::class.java.isAssignableFrom(type) -> WireValue.of(WorldRef::class.java)
        type == UUID::class.java -> WireValue.text(36, UUID_PATTERN)
        type == NamespacedKey::class.java -> WireValue.text()
        else -> argument(type)
    }

    fun encode(value: Any?): Any? = when (value) {
        is Player -> PlayerRef(value.uniqueId.toString())
        is World -> WorldRef(value.uid.toString())
        is WorldCreator -> NativeWorldCreator(value.name(), value.type(), value.generatorSettings().takeIf(String::isNotEmpty))
        is Location -> value.world?.let { world ->
            NativePosition(
                WorldRef(world.uid.toString()), value.x, value.y, value.z,
                Location.normalizeYaw(value.yaw).toDouble(), Location.normalizePitch(value.pitch).toDouble(),
            )
        }
        is Enum<*> -> value.name
        is UUID, is NamespacedKey -> value.toString()
        is Number -> value.takeIf { it.toDouble().isFinite() }
        else -> value
    }

    fun decode(value: JsonElement, type: Class<*>): (Server) -> Any? {
        if (type == World::class.java) {
            val uuid = UUID.fromString(GameContract.json.fromJson(value, WorldRef::class.java).uuid)
            return { server -> requireNotNull(server.getWorld(uuid)) { "World is no longer loaded" } }
        }
        if (type == WorldCreator::class.java) {
            val creator = GameContract.json.fromJson(value, NativeWorldCreator::class.java)
            return { WorldCreator.name(creator.name).type(creator.type).generatorSettings(creator.generatorSettings.orEmpty()) }
        }
        if (type == Location::class.java) {
            val point = GameContract.json.fromJson(value, NativePosition::class.java)
            val uuid = UUID.fromString(point.world.uuid)
            return { server ->
                val world = requireNotNull(server.getWorld(uuid)) { "Unknown destination world" }
                Location(world, point.x, point.y, point.z, point.yaw.toFloat(), point.pitch.toFloat())
            }
        }
        val decoded = GameContract.json.fromJson(value, type)
        return { decoded }
    }
}
