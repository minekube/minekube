package com.minekube.games.demo

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.reflect.TypeToken
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import kotlin.reflect.KFunction

internal class ActionBinding<T, R>(
    val tag: String,
    val shape: PacketShape,
    private val decode: (JsonObject) -> (T) -> R,
) {
    fun prepare(body: JsonObject): (T) -> R {
        shape.validate(body, tagged = true)
        return decode(body)
    }
}

internal fun demoAction(tag: String, execute: KFunction<Int>): ActionBinding<LegacyDemoBindings, Int> {
    val method = LegacyDemoBindings::class.java.declaredMethods.single { it.name == execute.name }
    val parameters = method.parameters
    val fields = parameters.map { parameter ->
        check(parameter.isNamePresent) { "Missing JVM parameter names for $tag" }
        val value = WireValue.of(parameter.type, parameter, parameter.parameterizedType)
        WireField(parameter.name, value, parameter.isAnnotationPresent(Optional::class.java))
    }
    return ActionBinding(tag, PacketShape(tag, fields)) { body ->
        val arguments = Array<Any?>(parameters.size) { index ->
            val parameter = parameters[index]
            GameContract.json.fromJson(body.get(parameter.name), parameter.parameterizedType)
        }
        val prepared: (LegacyDemoBindings) -> Int = { demo -> method.call(demo, *arguments) as Int }
        prepared
    }
}

internal fun Method.call(target: Any, vararg arguments: Any?): Any? = try {
    invoke(target, *arguments)
} catch (error: InvocationTargetException) {
    throw error.targetException
}

internal class PreparedAction(val slow: Boolean = false, val onTick: () -> CompletableFuture<ActionResult>)

internal object GameContract {
    val json = GsonBuilder().setPrettyPrinting().create()

    @JvmRecord
    internal data class DemoAliases(
        val actions: Map<String, Map<String, List<String>>>,
        val events: Map<String, NativeEventRecipe>,
    )

    @JvmRecord
    internal data class NativeSelection(val events: List<String>?, val actions: List<String>?)

    private val demoAliases = checkNotNull(GameContract::class.java.getResourceAsStream("/demo-aliases.json"))
        .bufferedReader().use { json.fromJson(it, DemoAliases::class.java) }
    private val selection = System.getenv("MINEKUBE_GAMES_CAPABILITIES_FILE")?.let { path ->
        Files.newBufferedReader(Path.of(path)).use { json.fromJson(it, NativeSelection::class.java) }
    }
    private val eventInventory = PaperEventCatalog.discover()
    private val methodInventory = NativeActions.inventory()
    private val storageActions = listOf(
        storageAction("games.worldStorage.owned") { name ->
            CompletableFuture.completedFuture(ActionResult(1, json.toJsonTree(owned(name))))
        },
        storageAction("games.worldStorage.delete", ManagedWorldStorage::delete),
    ).associateBy { it.tag }
    private val selectedStorage = selection?.actions.orEmpty().mapNotNull(storageActions::get).associateBy { it.tag }
    private val selectedActions = selection?.actions.orEmpty().distinct().filterNot(storageActions::containsKey).associateWith { id ->
        val entry = requireNotNull(methodInventory[id]) { "Unknown native method: $id" }
        requireNotNull(entry.binding) { "$id: ${entry.description["unavailable"]}" }
    }

    // Load the same bindings in the exporter and inside Paper. Discovery invokes no gameplay code.
    private val aliases = NativeActions.demoAliases(demoAliases.actions).associateBy { it.tag }
    private val demoActions = LegacyDemoBindings.actions.associateBy { it.tag }
    private val actionShapes = (aliases.values + selectedActions.values + selectedStorage.values + demoActions.values).let { bindings ->
        bindings.associate { it.tag to it.shape }.toSortedMap().also {
            check(it.size == bindings.size) { "Duplicate action tag" }
        }
    }

    private val events = GameEvent::class.java.permittedSubclasses.associateWith {
        it.getAnnotation(EventTag::class.java).value
    }

    private val extraEvents = System.getenv("MINEKUBE_GAMES_EVENTS_FILE")?.let { path ->
        Files.newBufferedReader(Path.of(path)).use {
            json.fromJson(it, object : TypeToken<Map<String, NativeEventRecipe>>() {})
        }
    }.orEmpty()
    val nativeEvents = (demoAliases.events + extraEvents).mapNotNull { (tag, recipe) -> NativeEvent.demoAlias(tag, recipe) } +
        selection?.events.orEmpty().distinct().map { name ->
            NativeEvent.bind(requireNotNull(eventInventory[name]) { "Unknown native event: $name" })
        }
    private val eventShapes = buildMap {
        events.forEach { (type, tag) -> check(put(tag, PacketShape.of(type)) == null) { "Duplicate event tag $tag" } }
        nativeEvents.forEach { event -> check(put(event.tag, event.shape) == null) { "Duplicate event tag ${event.tag}" } }
    }.toSortedMap()

    val capabilities = Capabilities(actionShapes.keys.toList(), eventShapes.keys.toList())
    val openApi by lazy(::buildOpenApi)

    fun encodeEvent(event: GameEvent): JsonObject =
        json.toJsonTree(event).asJsonObject.apply { addProperty("_tag", events.getValue(event.javaClass)) }

    private fun storageAction(
        tag: String, operation: ManagedWorldStorage.(String) -> CompletableFuture<ActionResult>,
    ): ActionBinding<ManagedWorldStorage, CompletableFuture<ActionResult>> =
        ActionBinding(tag, PacketShape(tag, listOf(WireField("name", WireValue.text(32, WORLD_NAME))))) { body ->
            val name = body.get("name").asString
            val run: (ManagedWorldStorage) -> CompletableFuture<ActionResult> = { storage -> storage.operation(name) }
            run
        }

    fun prepareAction(body: JsonObject, context: NativeActions.Context, demo: LegacyDemoBindings): PreparedAction {
        val tag = body.get("_tag")
        require(tag.isString()) { "Expected action tag" }
        val id = tag.asString
        selectedStorage[id]?.let { binding ->
            val action = binding.prepare(body)
            return PreparedAction(slow = true) { action(context.worlds) }
        }
        selectedActions[id]?.let { binding ->
            val action = binding.prepare(body)
            return PreparedAction(slow = methodInventory.getValue(id).slow) { CompletableFuture.completedFuture(action(context)) }
        }
        aliases[id]?.let { binding ->
            val action = binding.prepare(body)
            return PreparedAction { CompletableFuture.completedFuture(ActionResult(action(context.server))) }
        }
        val binding = requireNotNull(demoActions[id]) { "Unknown action" }
        val action = binding.prepare(body)
        return PreparedAction { CompletableFuture.completedFuture(ActionResult(action(demo))) }
    }

    private fun buildOpenApi(): String {
        val schemas = mutableMapOf<String, Any>()
        PacketShape.of(TargetStatus::class.java).addTo(schemas)
        val results = selectedActions.keys.mapNotNull { methodInventory.getValue(it).result } +
            listOfNotNull(WireValue.of(WorldRef::class.java).takeIf { "games.worldStorage.owned" in selectedStorage })
        results.forEach { it.nested?.addTo(schemas) }
        val values = results.map { it.schema }.distinct()
        val resultFields = buildMap {
            put("affected", WireValue.number(true, 0, Int.MAX_VALUE).schema)
            if (values.isNotEmpty()) put("value", if (values.size == 1) values.single() else mapOf("anyOf" to values))
        }
        schemas["ActionResult"] = mapOf("type" to "object", "properties" to resultFields,
            "required" to listOf("affected"), "additionalProperties" to false)
        LocalEvents.decision.addTo(schemas)
        schemas["LocalEvent"] = LocalEvents.schema
        schemas["Action"] = mapOf("oneOf" to actionShapes.map { (tag, shape) ->
            shape.addNestedTo(schemas)
            shape.schema(tag)
        })
        val nativeOrigins = nativeEvents.associate { it.tag to it.origin }
        schemas["GameEvent"] = mapOf("oneOf" to eventShapes.map { (tag, shape) ->
            shape.addNestedTo(schemas)
            val schema = shape.schema(tag)
            val origin = nativeOrigins[tag]
            if (origin == null) schema else schema + ("x-minekube-native-event" to origin)
        })
        val auth = listOf(mapOf("bearer" to emptyList<String>()))
        return json.toJson(mapOf(
            "openapi" to "3.1.0",
            "info" to mapOf("title" to "Minekube Paper adapter", "version" to "1.0.0"),
            "x-minekube-native-events" to eventInventory.mapValues { (_, type) -> PaperEventCatalog.describe(type) },
            "x-minekube-native-methods" to methodInventory.mapValues { (_, method) -> method.description },
            "paths" to mapOf(
                "/status" to mapOf("get" to mapOf(
                    "operationId" to "targetStatus", "security" to auth,
                    "responses" to mapOf("200" to response("Target status", "TargetStatus")),
                )),
                "/actions" to mapOf("post" to mapOf(
                    "operationId" to "performAction", "security" to auth,
                    "requestBody" to mapOf("required" to true, "content" to jsonContent("Action")),
                    "responses" to mapOf(
                        "200" to response("Action applied", "ActionResult"),
                        "422" to mapOf("description" to "Invalid or unsupported action"),
                    ),
                )),
            ),
            "components" to mapOf(
                "schemas" to schemas,
                "securitySchemes" to mapOf("bearer" to mapOf("type" to "http", "scheme" to "bearer")),
            ),
        ))
    }

    private fun response(description: String, schema: String) =
        mapOf("description" to description, "content" to jsonContent(schema))

    private fun jsonContent(schema: String) = mapOf("application/json" to mapOf("schema" to schemaRef(schema)))

    @JvmStatic
    fun main(args: Array<String>) {
        val output = Path.of(args.single()).toAbsolutePath()
        Files.createDirectories(output.parent)
        Files.writeString(output, openApi)
    }
}
