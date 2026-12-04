package com.minekube.games.demo

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import org.bukkit.Location
import org.bukkit.event.Event
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.plugin.java.JavaPlugin
import java.lang.reflect.Method

@JvmRecord
internal data class NativeEventRecipe(
    val type: String,
    val fields: Map<String, String>,
    val optional: List<String>?,
    val nextTick: Boolean,
)

internal class NativeEvent private constructor(
    val tag: String,
    private val type: Class<out Event>,
    private val fields: List<Projection>,
    private val paths: Map<String, String>,
    private val nextTick: Boolean,
    private val exactType: Boolean,
) {
    val shape = PacketShape(tag, fields.map { it.field })
    val origin = mapOf("type" to type.name, "fields" to paths)

    fun register(plugin: JavaPlugin, listener: Listener, emit: (JsonObject) -> Unit) {
        plugin.server.pluginManager.registerEvent(type, listener, EventPriority.NORMAL, { _, event ->
            if (event.isAsynchronous || !type.isInstance(event) || (exactType && event.javaClass != type)) return@registerEvent
            val payload = JsonObject().apply { addProperty("_tag", tag) }
            for ((field, read) in fields) {
                val value = read(event)
                if (value == null) {
                    if (!field.optional) return@registerEvent
                } else {
                    payload.add(field.name, value)
                }
            }
            if (nextTick) plugin.server.scheduler.runTask(plugin, Runnable { emit(payload) }) else emit(payload)
        }, plugin)
    }

    private data class Projection(val field: WireField, val read: (Event) -> JsonElement?)

    companion object {
        fun bind(type: Class<out Event>): NativeEvent {
            val fields = PaperEventCatalog.getters(type).mapNotNull { getter ->
                val value = NativeWire.projection(getter.returnType) ?: return@mapNotNull null
                // Native getters can return null or an out-of-range value in a particular event.
                Projection(WireField(getter.name, value, optional = !getter.returnType.isPrimitive)) { event ->
                    val projected = NativeWire.encode(getter.call(event)) ?: return@Projection null
                    GameContract.json.toJsonTree(projected).takeIf(value.accepts)
                }
            }
            return NativeEvent(type.name, type, fields, fields.associate { it.field.name to it.field.name }, false, true)
        }

        fun demoAlias(tag: String, recipe: NativeEventRecipe): NativeEvent? {
            val type = PaperEventCatalog.eventClass(recipe.type) ?: return null
            val fields = recipe.fields.map { (name, path) ->
                val optional = name in recipe.optional.orEmpty()
                project(type, name, path, optional) ?: return null
            }
            return NativeEvent(tag, type, fields, recipe.fields, recipe.nextTick, false)
        }

        private fun project(type: Class<out Event>, name: String, path: String, optional: Boolean): Projection? {
            if (path == "\$capabilities") return Projection(WireField(name, WireValue.of(Capabilities::class.java), optional)) {
                GameContract.json.toJsonTree(GameContract.capabilities)
            }
            var result: Class<*> = type
            val getters = path.split('.').map { getterName ->
                val method = PaperEventCatalog.getter(result, getterName) ?: return null
                result = method.returnType
                method
            }
            val value = when (result) {
                String::class.java -> when (name) {
                    "player" -> WireValue.text(16, PLAYER)
                    "world" -> WireValue.text(120)
                    else -> WireValue.text()
                }
                Int::class.java -> if (name == "online") WireValue.number(true, 1, Int.MAX_VALUE) else WireValue.of(result)
                Boolean::class.java -> WireValue.boolean
                Location::class.java -> WireValue.of(BlockPosition::class.java)
                else -> return null
            }
            return Projection(WireField(name, value, optional)) { event ->
                val resolved = getters.fold<Method, Any?>(event) { receiver, get -> receiver?.let { get.call(it) } }
                val projected = if (resolved is Location) resolved.toBlockPosition() else resolved
                projected?.let(GameContract.json::toJsonTree)
            }
        }
    }
}
