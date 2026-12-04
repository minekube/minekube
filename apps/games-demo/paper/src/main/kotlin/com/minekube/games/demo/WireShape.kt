package com.minekube.games.demo

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import java.lang.reflect.AnnotatedElement
import java.lang.reflect.Modifier
import java.lang.reflect.ParameterizedType
import java.lang.reflect.Type

internal class WireValue(
    val schema: Map<String, Any>,
    val nested: PacketShape? = null,
    val accepts: (JsonElement) -> Boolean,
) {
    companion object {
        val boolean = WireValue(mapOf("type" to "boolean")) { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }

        fun text(max: Int? = null, pattern: String = ""): WireValue {
            val regex = pattern.takeIf(String::isNotEmpty)?.toRegex()
            val schema = buildMap {
                put("type", "string")
                if (max != null) {
                    put("minLength", 1)
                    put("maxLength", max)
                }
                if (regex != null) put("pattern", pattern)
            }
            return WireValue(schema) { value ->
                value.isString() && value.asString.let { text ->
                    (max == null || text.isNotEmpty() && text.codePointCount(0, text.length) <= max) &&
                        (regex == null || regex.matches(text))
                }
            }
        }

        fun number(integer: Boolean, min: Number, max: Number): WireValue {
            val range = min.toString().toBigDecimal()..max.toString().toBigDecimal()
            return WireValue(mapOf("type" to if (integer) "integer" else "number", "minimum" to min, "maximum" to max)) {
                it.isJsonPrimitive && it.asJsonPrimitive.isNumber &&
                    it.asString.toBigDecimalOrNull()?.let { value ->
                        value in range && (!integer || value.stripTrailingZeros().scale() <= 0)
                    } == true
            }
        }

        fun of(type: Class<*>, annotations: AnnotatedElement? = null, genericType: Type = type): WireValue = when (type) {
            String::class.java -> {
                val rules = annotations?.getAnnotation(Text::class.java)
                text(rules?.max, rules?.pattern.orEmpty())
            }
            Boolean::class.javaPrimitiveType, Boolean::class.javaObjectType -> boolean
            Int::class.javaPrimitiveType, Int::class.javaObjectType -> {
                val bounds = annotations?.getAnnotation(Bounds::class.java)
                number(true, bounds?.min ?: Int.MIN_VALUE, bounds?.max ?: Int.MAX_VALUE)
            }
            Double::class.javaPrimitiveType, Double::class.javaObjectType -> {
                val bounds = checkNotNull(annotations?.getAnnotation(Bounds::class.java)) { "Missing bounds for $annotations" }
                number(false, bounds.min, bounds.max)
            }
            List::class.java -> {
                val item = of((genericType as ParameterizedType).actualTypeArguments.single() as Class<*>)
                val max = annotations?.getAnnotation(ListLimit::class.java)?.value
                val schema = buildMap {
                    put("type", "array")
                    put("items", item.schema)
                    if (max != null) put("maxItems", max)
                }
                WireValue(schema, item.nested) {
                    it.isJsonArray && (max == null || it.asJsonArray.size() <= max) && it.asJsonArray.all(item.accepts)
                }
            }
            else -> if (type.isEnum) {
                checkNotNull(NativeWire.argument(type))
            } else {
                val packet = PacketShape.of(type)
                WireValue(schemaRef(packet.name), packet) { it.isJsonObject && packet.accepts(it.asJsonObject) }
            }
        }
    }
}

internal data class WireField(val name: String, val value: WireValue, val optional: Boolean = false)

internal class PacketShape(val name: String, private val fields: List<WireField>) {
    fun schema(tag: String? = null): Map<String, Any> = mapOf(
        "type" to "object",
        "properties" to buildMap {
            if (tag != null) put("_tag", mapOf("type" to "string", "const" to tag))
            fields.forEach { put(it.name, it.value.schema) }
        },
        "required" to listOfNotNull(tag?.let { "_tag" }) + fields.filterNot { it.optional }.map { it.name },
        "additionalProperties" to false,
    )

    fun validate(body: JsonObject, tagged: Boolean = false) {
        var remaining = body.size() - if (tagged) 1 else 0
        for (field in fields) {
            val value = body.get(field.name)
            if (value == null && field.optional) continue
            require(value != null && field.value.accepts(value)) { "Invalid field: ${field.name}" }
            remaining--
        }
        require(remaining == 0) { "Unexpected fields" }
    }

    fun accepts(body: JsonObject): Boolean = try {
        validate(body)
        true
    } catch (_: IllegalArgumentException) {
        false
    }

    fun addNestedTo(components: MutableMap<String, Any>) {
        for (field in fields) field.value.nested?.addTo(components)
    }

    fun addTo(components: MutableMap<String, Any>) {
        if (components.putIfAbsent(name, schema()) == null) addNestedTo(components)
    }

    companion object {
        fun of(type: Class<*>): PacketShape {
            check(type.packageName == PacketShape::class.java.packageName) { "Unsupported wire type: ${type.name}" }
            val fields = type.declaredFields.filterNot { Modifier.isStatic(it.modifiers) || it.isSynthetic }
            check(fields.isNotEmpty()) { "No wire fields in ${type.name}" }
            return PacketShape(type.simpleName, fields.map { field ->
                WireField(field.name, WireValue.of(field.type, field, field.genericType), field.isAnnotationPresent(Optional::class.java))
            })
        }
    }
}

internal fun JsonElement?.isString(): Boolean = this != null && isJsonPrimitive && asJsonPrimitive.isString

internal fun schemaRef(name: String): Map<String, Any> = mapOf("\$ref" to "#/components/schemas/$name")
