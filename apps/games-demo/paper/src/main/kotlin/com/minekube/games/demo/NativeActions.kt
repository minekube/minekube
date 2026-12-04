package com.minekube.games.demo

import org.bukkit.Server
import org.bukkit.World
import org.bukkit.WorldCreator
import org.bukkit.entity.Player
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.util.UUID

/** Inventories public native methods; the target's selection controls which bindings are enabled. */
internal object NativeActions {
    private const val SAFE_INTEGER = 9_007_199_254_740_991L
    private val argumentTypes = mapOf<Class<*>, WireValue>(
        Boolean::class.java to WireValue.boolean,
        Int::class.java to WireValue.of(Int::class.java),
        Long::class.java to WireValue.number(true, -SAFE_INTEGER, SAFE_INTEGER),
        Double::class.java to WireValue.number(false, -Double.MAX_VALUE, Double.MAX_VALUE),
    )

    internal data class Context(val server: Server, val worlds: ManagedWorldStorage)

    private data class Receiver(
        val type: Class<*>,
        val reference: WireValue,
        val resolve: (Server, UUID) -> Any?,
    )

    private val receivers = listOf(
        Receiver(Player::class.java, WireValue.of(PlayerRef::class.java), Server::getPlayer),
        Receiver(World::class.java, WireValue.of(WorldRef::class.java), Server::getWorld),
    )

    internal class DiscoveredMethod(
        val description: Map<String, Any>,
        val binding: ActionBinding<Context, ActionResult>?,
        val result: WireValue?,
        val slow: Boolean,
    )

    fun inventory(): Map<String, DiscoveredMethod> = buildMap {
        for (api in receivers.map { it.type } + Server::class.java) {
            val receiver = receivers.firstOrNull { it.type == api }
            val methods = api.methods.filter {
                !it.isBridge && !it.isSynthetic && it.declaringClass != Any::class.java
            }
            for (method in methods.sortedBy(::signature)) {
                val id = "${api.name}#${signature(method)}"
                val parameters = method.parameterTypes.map(NativeWire::argument)
                val returnsStatus = method.returnType == Void.TYPE || method.returnType == Boolean::class.javaPrimitiveType
                val result = if (returnsStatus) null else NativeWire.projection(method.returnType)
                val unavailable = when {
                    Modifier.isStatic(method.modifiers) -> "Static methods have no target resource"
                    !returnsStatus && result == null -> "Unsupported result type"
                    parameters.any { it == null } -> "Unsupported argument type"
                    else -> null
                }
                val description = buildMap {
                    put("returnType", method.returnType.typeName)
                    put("parameters", method.parameters.mapIndexed { index, parameter ->
                        mapOf("name" to parameterName(index, parameter), "type" to parameter.type.typeName)
                    })
                    if (unavailable != null) put("unavailable", unavailable)
                }
                val createsWorld = api == Server::class.java && method.returnType == World::class.java &&
                    method.parameterTypes.contentEquals(arrayOf(WorldCreator::class.java))
                val binding = if (unavailable == null) bind(id, receiver, method, parameters.filterNotNull(), createsWorld) else null
                val slow = createsWorld || api == Server::class.java && World::class.java in method.parameterTypes
                put(id, DiscoveredMethod(description, binding, result, slow))
            }
        }
    }.toSortedMap()

    private fun signature(method: Method) =
        method.name + method.parameterTypes.joinToString(",", "(", ")") { it.typeName }

    private fun bind(
        id: String, receiver: Receiver?, method: Method, types: List<WireValue>, createsWorld: Boolean,
    ): ActionBinding<Context, ActionResult> {
        val arguments = types.mapIndexed { index, type -> WireField(parameterName(index, method.parameters[index]), type) }
        val shape = PacketShape(id, listOfNotNull(receiver?.let { WireField("target", it.reference) }) + arguments)
        return ActionBinding(id, shape) { body ->
            val uuid = receiver?.let { UUID.fromString(body.getAsJsonObject("target").get("uuid").asString) }
            val values = arguments.mapIndexed { index, field ->
                NativeWire.decode(body.get(field.name), method.parameterTypes[index])
            }
            val prepared: (Context) -> ActionResult = run@{ (server, worlds) ->
                val target = if (receiver == null) server else receiver.resolve(server, checkNotNull(uuid)) ?: return@run ActionResult(0)
                val args = values.map { it(server) }.toTypedArray()
                val result = if (createsWorld) {
                    worlds.create(args.single() as WorldCreator) { method.call(target, *args) as World? }
                } else method.call(target, *args)
                when {
                    method.returnType == Void.TYPE -> ActionResult(1)
                    result == null || result == false && method.returnType == Boolean::class.javaPrimitiveType -> ActionResult(0)
                    method.returnType == Boolean::class.javaPrimitiveType -> ActionResult(1)
                    else -> ActionResult(1, NativeWire.encode(result)?.let(GameContract.json::toJsonTree))
                }
            }
            prepared
        }
    }

    private fun parameterName(index: Int, parameter: java.lang.reflect.Parameter): String =
        if (parameter.isNamePresent && parameter.name != "target" && parameter.name != "_tag") parameter.name else "arg$index"

    fun demoAliases(approved: Map<String, Map<String, List<String>>>): List<ActionBinding<Server, Int>> {
        val worlds = demoAliases(
            World::class.java, "world", WireValue.text(120),
            { server, name -> requireNotNull(server.getWorld(name)) { "Unknown world" } },
            approved["world"].orEmpty(),
        )
        val players = demoAliases(
            Player::class.java, "player", WireValue.text(16, PLAYER),
            Server::getPlayerExact, approved["player"].orEmpty(),
        )
        return worlds + players
    }

    private fun <T : Any> demoAliases(
        api: Class<T>,
        target: String,
        selector: WireValue,
        resolve: (Server, String) -> T?,
        approved: Map<String, List<String>>,
    ): List<ActionBinding<Server, Int>> {
        val methods = api.methods.groupBy { it.name }
        return approved.mapNotNull { (name, arguments) ->
            require(arguments.distinct().size == arguments.size && target !in arguments && "_tag" !in arguments) {
                "Conflicting parameter names for $target.$name"
            }
            val method = methods[name].orEmpty().filter {
                !Modifier.isStatic(it.modifiers) && it.returnType == Void.TYPE &&
                    it.parameterCount == arguments.size && it.parameterTypes.all(argumentTypes::containsKey)
            }.singleOrNull() ?: return@mapNotNull null
            val parameters = arguments.zip(method.parameterTypes.asList())
            val fields = parameters.map { (key, type) -> WireField(key, argumentTypes.getValue(type)) }
            val shape = PacketShape(name, listOf(WireField(target, selector)) + fields)
            ActionBinding("$target.$name", shape) { body ->
                val key = body.get(target).asString
                val values = parameters.map { (field, type) -> GameContract.json.fromJson(body.get(field), type) }
                val action: (Server) -> Int = run@{ server ->
                    val receiver = resolve(server, key) ?: return@run 0
                    method.call(receiver, *values.toTypedArray())
                    1
                }
                action
            }
        }
    }
}
